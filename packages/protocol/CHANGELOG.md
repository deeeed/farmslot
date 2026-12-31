# Changelog

All notable changes to `@farmslot/protocol` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.101.0 - 2027-01-01

- Add lead-driven runs (ADR-088): `parentSession` and `interactive` on `run.create`, the `run.review` and `run.close` methods, and the run's lead state (`waitingOn`, turn, steer and lead-wait counts, reviews, close record).
- `native.session.send`, `read` and `respond` accept a `runId` in place of a session for a lead-driven run.
- Drops carry the `runId` of the lead-driven run whose worker pushed them. `FARMSLOT_RUN_ID` and `FARMSLOT_TASK_DIR` are reserved environment names.
- Add the project pack types: `PackOrigin`, `PackCheck`, `ProjectPlan`, `ProjectSourceStatus` and the operation error codes.
- Add the `project.import`, `project.update`, `project.export`, `project.operation`, `project.sourceStatus` and `project.checkUpdates` contracts, and the `project.operation.step` event.
- Move `autoCheckUpdates` from `PackOrigin` to `PackPreferences`, beside `allowAutoUpdateHook`.
- Add `@farmslot/protocol/surfaces/import-link`, which reads and writes import links.
- Projects can declare `computer_use` profiles, a pool file can set `computer_use.policy`, and `MachineHealth.computerUse` reports whether a Mac's screen can be used, by whom and what blocks it (ADR-090).
- New admin methods `computerUse.install`, `computerUse.approve` and `computerUse.revoke`, and a `node-tool` action kind for runtime capability providers.
- Add `attachmentRefs` to queued command receipts and `native.session.attachment.read`, which reads a staged file back in pieces.
- Address a device no slot configures by its machine and identity, and report `direct`, `activeRuns` and the `devicectl` source in the device fleet. A take-over sent with `expectIdle` is refused with `DEVICE_IN_USE` instead of stopping a run.
- Add key-bound person sessions: `ticket` and `dpop` on `auth.connect`, `capabilities.wsTickets`, `keyBound` on device sessions, and the `./dpop` and `./person-session-keys` entry points with the shared client.
- `NodeNativeHostState` carries a native host's eval capsule version, and a skewed host's runtime build and eval compatibility, all optional.
- `EvalBlindTrial.nativeHost` records the native host that started a trial's worker process, as `NativeSessionInfo.nativeHost` reports it.
- Disk alerts judge a root partition under 100 GB by its free share (a warning under 25%, critical under 15%) when the host keeps its home or stores on another volume. It no longer marks the host critical while `/home` has room, and no longer hides a full `/home`. Every other volume keeps the 100 GB and 50 GB limits.
- `run.delete` and `run.bulkDelete` accept `collectBundles` and report the bundle space freed and links that could not be updated; bulk deletion names the deleted and skipped runs.
- `NodeSystemMetrics.egress` reports whether a host can reach the internet: `ok`, `degraded` or `down`, with the stage and error code of each failed probe. `@farmslot/protocol/node/egress-probe` runs the check, and a host that is not `ok` counts as needing attention in Fleet.
- Add the `inlineGrant` node-link capability and the `durable` command option, which let a gateway send a durable command and its grant in one request.
- Treat `file.inspect` as a read-only probe that needs no receipt.
- Add `plaintextExposureWarning` for a gateway that listens on every network interface without TLS.
- Breaking: replace `configuredSshTarget` with `configuredSshHost`.
- Screenshot entries in `artifact-manifest.json` accept a `hud` block with the step, intent, outcome, duration and criteria they show; `readScreenshotHud` reads it.
- Order session PRs open first, then created by the session, then newest, in every shared PR list.
- Add `toParent` to `native.session.send`, `parentNotify` to the session hierarchy, and `lastTurnText` and `createdPrs` to session reads.
- Gateway speech-to-text status names the model in use, without provider addresses, keys or commands.
- Add `@farmslot/protocol/voice`: one transcriber shape, a transcription context (language, keywords, replacements, hint), a sub-millisecond glossary and streamed transcription events.
- Recipe validation reports stylistic `workflow.invalid_intent` phrasing (generic verbs, UI mechanics such as `Click the Holders tab`) as a warning. A missing or empty intent, an official action name, or a copy of the node id, action, selector, test id or ref is still an error.
- Export `BLIND_EVAL_ISOLATION_OPENING`, the pattern that recognizes the isolation rules of a blind eval brief.
- Add the `GatewayListener` type and an optional `listeners` list to `GatewayListenInfo`.
- Export `isSmallRoot`, the rule that judges a small root partition beside the workload volumes by its free share.
- Native sessions report `hostStoppedAt`, and a run waiting for a worker whose native host stopped carries the cause and its resume deadline.
- `run.list` summary rows of done and cancelled runs keep what lists show and drop the rest, about a third of their earlier size. `run.get` still returns the whole run.
- Summary rows carry what Evals and Runs need for a trial: its trial id, review runner and model, base commit, harness profile, GitHub issue and worker effort.
- `resourceChanges.summaryRows` names the revision of a gateway's summary rows. Rows a client kept from an earlier revision are read again once.

## 0.100.0 - 2026-12-29

- Evals comparisons share one model and scorecard for archived and live trials: `evalArchiveWorkbench`, `evalCompareScorecard` and `evalComparePatches`.
- Compare links take `tab=scorecard` (the new default) and `tab=evidence`; old `tab=acceptance` links open Evidence. `evalPick` holds live trials picked for a comparison and `evalDiff` the diff layout.
- Evals links take `evalSort=oldest`; newest first is the default and is left out. Both apps share the order through `sortEvalRuns`, `sortEvalCases`, `sortEvalDatasets` and `sortEvalBenchTrials`.
- Eval datasets and stored eval cases take operator-only `tags`, normalized like run tags. `eval.dataset.create` and `eval.dataset.case.upsert` accept them, and the new `eval.dataset.update` changes a dataset's label, description or tags in place.
- The `evalTag` link parameter filters the Evals dataset and case lists by tag, and their search reads tags.
- The `domain` badge is gone from eval case provenance. Use a tag instead.
- `eval.dataset.case.upsert` takes `case: { caseId }` for a stored case, so an edit of its tags or metadata never resends older copies of its other fields.
- `eval.dataset.list` accepts `includeCases`: each listed dataset then carries its `cases`, as `eval.dataset.get` returns them. The default is unchanged.
- Evals links now hold the Cases list (`evalList`), its order (`evalCaseSort`), the live trial coverage and dataset filters, and whether empty and superseded datasets are hidden.
- `evalCellQueueParams`, `evalCellTrialId` and `evalReviewAxis` take `review: false` for a trial without an LLM judge, kept apart from judged arms. `evalLaunchReview` reads the choice from a link.
- Stored eval cases can record where they come from in operator-only `metadata`: `prUrl`, `jiraKey`, `jiraUrl`, `baseSha`, `mergeCommitSha` and `mergedAt`. `eval.dataset.get` also returns `references`, what each case's reference package records of the original change. `eval.dataset.case.upsert` accepts `metadataPatch`, which changes single metadata keys and keeps the rest.
- Live eval trials can be grouped by the case they ran, with what each relaunch changed: model, effort, runner, recipes, skills or harness.
- Full and summary `run.list` rows of eval trials carry a small `setup` (skills, harness and library versions), so clients can compare relaunches without reading each run.
- The publish action after an attestation reads "Attest and publish PR".
- Live eval rollups name their trials in `runIds`, and `evalLiveRollupKey` and `evalLiveReviewView` give a trial's scorecard and a scorecard's review verdict. Benchmark rollups name their `runner` when every trial shares it.
- `EVAL_SCORECARD_VIEW` keeps the open live scorecard and the trials compared from it in the link.
- Add the Subscriptions view model: opaque account references, masked emails, quota pace, provider capacity and per-pool cooling.
- Keep the freshest unexpired quota sample per pool and window when several machines hold one account.
- Add a `90d` analytics window and per-account cost rows.
- Add `resetCredits` to native seat quota and provider account rows, and `resetSupport` per runner row.
- Add admin methods `providerAccounts.resetOptions` and `providerAccounts.useReset`, and the node capability `accountResets`.
- Identify a Codex account by workspace and email, so one email in two workspaces is two accounts.
- Add quota watches, `expectedLastCommandId` on native session sends, the shared rate-limit banner model and the `chat.quota.autoResume` preference (off by default).
- Add `node/socket-heartbeat`, which ends a WebSocket whose peer has gone silent.
- Replace `configuredNodeLinkEnabled` with `configuredNodeLinkMode`, which tells an unset pool from one that names no SSH host.
- Accept a pool file without `host` and `ssh_user`, for a machine the gateway cannot reach over SSH.
- `eval.suite.cap.update` takes `paused`, and `cap` is now optional; a field left out keeps its value. Cap summaries carry `paused`.
- `dispatch.queue.list` also returns `evalCapGroups`: the usage and pause of each eval group with queued cells, and of every paused group.
- A first conversation open sends the newest 80 rows or 96 KB instead of 400 rows; older turns load as you scroll up. A client that already holds older rows keeps them.
- A reconnect replays up to 4,096 missed events, still bounded by bytes, instead of falling back to a full snapshot after 128.
- `HumanPublicationAdoptionReceipt.attested` is `true` when a person adopted the PR with `--attest-reviewed-publication`, including when its content also matched the reviewed patch.
- `HumanPublicationAdoptionReceipt.approver` is a `PublicationAdopter`: `subjectKind: 'service'` marks an adoption by a service principal.
- Add `resolveLocalGitHubAccountForWrite`, which refuses a GitHub write when `github-accounts.json` exists but maps no account for the repository owner.
- `DeviceInventorySource` has an optional `notInstalled` flag, set when a device tool is missing from the host rather than failing.
- Runs record the accepted review-fix turn and how many automatic passes were charged (`engineState.reviewFixRetry`), so a gateway restart resumes that fix and keeps the count.
- `evalTrialKind` names only review trials; a proof trial reads as its `qa` flow. `isEvalCandidateRun` is the shared test for an eval candidate run.
- Drop a frozen peer over `wss://` as soon as over `ws://`: the heartbeat no longer takes its own ping leaving the TLS write buffer for an answer.
- A visual judgment receipt must name a recorded moment or a retained file with its digest. One that names neither no longer qualifies.
- `EvalTrialIsolation.noSkills` records that a blind review trial's worker runs without skills.
- `NativeSendQueue` sends each session's messages one at a time, in order; a failed one does not hold up the next. `resolveNativeOutbox` lists the messages the host has not reported yet as sending or unconfirmed.
- `evalTrialKind` tells a review trial from the flow that carries it.
- Remote clients ask for lean chat updates: ids that every event repeats are sent once per frame, and only the command receipts that changed are sent. Older clients and gateways keep the full form.

## 0.99.0 - 2026-12-28

- Add a `review` eval task profile that pins a change by its full `baseCommit` and `headCommit`, with shared checks, launch rules and a findings count (`reviewOutput`) on result packages.
- Add `reviewOutput` to benchmark trials, the checklist and finding counts of review arms to their rollups, and `reviewRange` to the display of eval runs.
- `classifyNativeUserMessage` tells the operator's own chat messages from `[from: <sender>]` relays and `[watch:<kind>]` wakes.
- Eval suite launches can carry a no-recipe arm: `recipeLibraries: []` gets its own trial identity, runs in the blind capsule and is reported as a problem on proof cases.
- Evals lists share one search and filter contract (`filterEvalRuns`, `filterEvalScorecardRuns`, `filterEvalDatasets`, `filterEvalCases`), and `evalLiveRollups` computes scorecards from the eval trials a gateway ran.
- Find `capture-helper` inside an installed `Farmslot.app`, after overrides and workspace builds and before npm and `PATH` installs. Its source is reported as `app-bundle`.
- Replying to a `[from: <sender>]` relay or a `[watch:<kind>]` wake tells the agent who wrote the quoted message instead of calling it "my earlier message".
- Add `RecipeLibraryRevision`, the source revision a task receipt records for each pinned recipe library.
- Add `recipeExecutionSourceIssue`, `acceptanceRowSourceIssue` and `qualifyAcceptanceProofSources`, the shared check that a recipe run proves the reviewed commit.

## 0.98.0 - 2026-12-27

- `EvalTrialIsolation` records `providerRootEnv`, and omits `browserCdpPort` when the trial's worker uses the slot browser.
- Add ADR-080 Part A unified `#sessions` workbench contracts (`WorkbenchRecord`, `WorkbenchEntityRef`, `WorkbenchRowKey`, `RunOrigin`), RPC schemas (`workbench.list`, `workbench.get`, `runtime.capability.claims`), ADR-071 resource keys, and URL view parameters (`kind`, `facet`, `sel`, `pane`).
- Add the ADR-080 Part B shared-device contracts: `$shared` device classes and physical claim ids, isolation policies and `isolation-receipt-v1`, durable windows and handoffs, lease authority (including `legacy-unattributed`), the canonical decimal principal generation, and the ADR-081 control binding.
- Add `slotEpoch` and `residualsVerifiedAt` to machine park records.
- The workbench tree, grouping and filter rules that Command Center used are now exported, so Companion shows the same rows the same way.
- `#runs` links resolve to the run list in Sessions (`#sessions?kind=run`) with every parameter kept, and Companion links to the run list round-trip to it. `normalizePlanAliasRoute` is renamed `normalizeViewAliasRoute`.
- Run links keep more of their meaning in Companion: a finished-only list stays finished-only, a tagged list opens every run, and a recording link still names its position when shared back.
- `sortRunListView` and `matchesWorkbenchQuery` are exported, so both apps sort runs the same way and search sessions by the gateway's own rules.
- The `facet` parameter marks an address as a Sessions workbench view, so it is now written for All too, and a search or grouping shared from Companion opens the workbench.
- A link to a saved evidence snapshot keeps its snapshot between Command Center and Companion, instead of opening the current evidence.
- A Command Center link to a report in a pinned snapshot names the snapshot.
- Add `native.session.task.attach`, `native.session.tmuxLinks.update` and `workbench.attention.resolve` (all admin-only), and report each chat's checklist progress, linked tmux panes and open request in the workbench contracts.
- Add the ADR-081 device control contracts: canonical device targets, control sessions, input events, UI and host tools, typed refusal codes, and the fleet device inventory.
- Add `device.inventory.fleet`, `device.control.takeOver`, `device.control.release`, `device.input`, `device.tools.ui`, `device.tools.host`, `runtime.capability.retryClean` and the `device.control.changed` event.
- Record human interventions on a run and the control override on a shared-device window.
- Give `#devices` URL state for the focused device, stream tier and tools drawer, and a Companion `/devices` link.
- Share the device lease, control, stream and tool decisions between Command Center and Companion.
- Add the ADR-081 v2 screen-stream envelopes (`0xAE` node→gateway, `0xDE` gateway→browser) with `encodeNodeFrameV2`/`decodeNodeFrameV2`, `encodeStreamFrameV2`/`decodeStreamFrameV2` and `isSeqAfter`; flag bit 6 marks gateway catch-up replay frames.
- Add stream quality tiers (`ScreenStreamTier`, `SCREEN_STREAM_TIER_PROFILES`, focus caps, `maxScreenStreamTier`). `stream.subscribe` and `screen.subscribe` gain `protocolVersion`/`tier` (and `consumerId` for nodes).
- Add the `stream.requestIdr` and `screen.requestIdr` methods (`StreamRequestIdrResult`) and the `stream.tierChanged` event (`StreamTierChangedPayload`).
- `stream.subscribe` accepts `retier: true` for tier-only changes; any other repeat subscribe restarts the viewer on a keyframe (fresh decoder after pause/resume).
- Add the `EvidenceReviewBundle` schema with its validator, verdict reducer and content-addressed id (ADR-082).
- Add the `EvidencePublisher` contract and validation for `project.json` `evidence.publish`.
- Evidence bundles take mode `off`: verdicts and case counts with no still or clip. The PR evidence section says media is off and has no link.
- The PR evidence section shows the bundle's one GIF preview beside its review link, under the same HTTPS and private-address rule.
- Refuse a bundle whose criterion ids differ only in spaces, since its table would print them alike.
- Add `evidenceReview` to the publication package and one shared sink secret rule, `evidenceSinkSecretIssue`.
- Add `renderEvidencePrSummary`: a criteria table and review link for a pull request, from an evidence bundle (ADR-082).
- Check the `region` of an `s3` evidence sink. Its `publicUrl` is the address of the bucket's root.
- Add the GitHub sign-in and account-link contract (`auth.github.start`, `auth.github.link.start`, `auth.github.link.complete`), the signed-in person's GitHub login, and the `githubSignIn` capability.
- Share the "Mine" rule for pull requests and add the `pr.mine.adopted` preference, so PRs you took over follow you to every device. `operator.prefs.set` changes it with `takeovers`, on gateways with the `prTakeovers` capability.
- Add the `member` role and workspace access, the member board, review-request and machine reads (`member.pr.list`, `member.review.list`, `member.node.list`), `prReview.request`, `prReview.held.list/accept/decline` and `pairing.createSelf`.
- Record on accepted review work who asked for it (`requestedBy`), and the note a team owner chose to pass on.
- Add member machines: `node.enrollment.create/redeem/list/approve/revoke/leave`, the pool `registration` block and link-only pools, which no reader can turn back into an SSH target.
- Add analytics record schema v3 cost contracts: `UsageBillingMode`, `AnalyticsUsageTotals`, `AnalyticsUsageSlice`, the `usage` block on `RunAnalyticsRecord`, and `kind: 'session'` records for native chat and Co-Pilot sessions.
- Extend `analytics.query` additively with `projects`, a gateway-resolved `window`, `bucket`, `billing` and `include`, returning `AnalyticsCostResult` (totals with prior-window deltas, billing-mode series, project/model/seat/role/flow rollups, top runs, failed spend, coverage).
- Add `analyticsQueryParams` validation, `#analytics` view-state fields (`view`, `range`, `project`, `metric`, `from`, `to`) and CSV/JSON cost export helpers.
- Quota windows carry an optional `group` for providers that meter model pools separately, and the shared quota view model (reset countdowns, window titles, fleet quota rows) now lives in `@farmslot/protocol`.
- `NativeSessionInfo.cwdGit` carries the repo and branch the owning host detected for the session cwd. `withDetectedGitLinks` fills unset work-link `repo` and `branch` from it, and `normalizeNativeSessionCwdGit` checks host-reported values.
- `repo:` session search accepts a bare or quoted checkout name and nested paths, as well as `owner/name`.
- Add `auto_recycle.cancelled_hold_hours` and `auto_recycle.refresh` project settings, and `Run.slotReclaimed.reason` for holds that ended without another run's request (`byRunId` is now optional).
- Merged-PR eval sources record the PR's own base and head commits as `prBaseSha` / `prHeadSha` provenance next to the landed `baseSha` / `headSha`.
- Let a client load native conversation code on first use: `createResourceCacheCore` takes a `conversationRuntime`. `createGatewayResourceCache` still bundles it.
- feat: export `pasteSizeLabel`, the length of a pasted text in lines or bytes
- `NativeSessionInfo` and `native.session.list` rows carry `activeSubagentCount` and `activeSubagents` (id, label, start time, at most 12) while a session runs subagents.
- Add the `ui.keyboardShortcuts` operator preference: per-identity keyboard shortcut overrides, action id to chord.
- Add the `launch.memory` operator preference: the last machine and up to 10 recent folders one identity launched in, with `launchRecord`, `mergeLaunchMemory` and `launchFoldersFor`. Saving it adds launches instead of replacing the list (`applyOperatorPrefs`).
- `OperatorPrefsClient.sync()` now makes every caller wait for the one read in flight.
- `deriveNativeSessionActivity` returns what a native session is doing now: running tools with the full command, start time, elapsed time and output tail; open approvals and questions; queued follow-ups with why each waits; active watches; and a compact pill summary. `session-liveness` is unchanged.
- Session watch contracts: `native.session.watch.list`, `native.session.watch.create`, `native.session.watch.cancel`, the `native.session.watches.changed` event, run, PR, timer and interval specs with bounds (16 active per session, interval at least 30s, at most 96 ticks), and duration and PR reference parsers.
- Add `buildChatSessionMentionIndex` and `resolveChatSessionMention` to resolve inline-code session names and IDs from `native.session.list` into session view links.
- Add bounded `NativeSessionSkillDescriptor` (`name`, `description` capped at 200 chars, `argumentHint`, `source`), optional `skillSource` on `NativeSessionAdvertisedCommand`, and shared `nativeSessionSkills`, `filterNativeSessionSkills`, `normalizeSkillDescription`, `normalizeSkillPickerInput`, `normalizeAdvertisedCommandsForSession`, and `skillRunPrompt` helpers.
- Add the `lead.mode` operator preference: the built-in Co-Pilot (default), one pinned chat, or off.
- Register the Command Center `#home` page as a view link. Companion opens it on its Fleet tab.
- Add the analytics view model Command Center and Companion share: cost KPIs, billing split, timeline, ops cards, number and delta labels, and filter edits.
- Map `#analytics` view links to the Companion `/analytics` screen and back.
- Command Center `#home` links now open Companion's Progress Home instead of its Fleet tab, and links to Companion's Home open `#home` in Command Center.
- Source selections accept run-only `commit` (full commit SHA) and `local-patch` (`baseCommit`, `patchSha256`, ingress-only `patchContent`, `label`) selections; pins, lock entries, receipts and run provenance carry `baseCommit`, `patchSha256`, `patchLabel` and `containsLocalPatch`.
- Add `validateSourcePatch`, `validateSourcePatchPayload`, `sourcePatchSha256`, `isSourceCommitId`, `sourceSelectionLabel`, `stripSourcePatchContent` and the intended-versus-resolved projection `deriveSourceIntendedResolved` (exposed on each source status row as `comparison`).
- `validateSourceSelection(s)` take a `SourceSelectionPolicy` (`scope`, `allowLocalPatch`); local patches are refused unless the caller opts in, and one run's encoded patches must total at most `SOURCE_PATCH_AGGREGATE_MAX_BYTES` (768 KiB). Add `evalHarnessSourceEntry` for source-only `eval_harnesses` entries and an `execution` (`pending` | `verified`) state on the intended-versus-resolved view; planned runs compare against their reported lock.
- Execution is `verified` only from a clean receipt of the execution node; the gateway's planning receipt keeps it `pending`.
- Add `PrivacyTier` (`personal`, `employer`, `local`) to project config, `run.create` and runs, with the fallback matrix and a fail-closed parser.
- Add `RUNNER_MODEL_PROVIDERS`, one catalog with each provider's label and privacy tier.
- Add the `provider_fallback` decision payload, `Run.providerFallbacks` receipts and the `run.provider.fallback` event.
- Node health samples carry per-volume disk telemetry read with statfs: `diskFreeBytes`, `diskTotalBytes`, `diskUsedPercent` and `diskVolumes` for the farm volumes, tightest first. `diskPercent` stays the root volume's used percent.
- New shared disk helpers: `diskAlertLevel` (warn under 100 GB free, critical under 50 GB), `machineDiskStatus`, `machineDiskAlertText` and `slotDiskFloorBlocker`. `MachineHealth.diskFloorBytes` carries the gateway's dispatch floor, and slot `hostLoad` carries `diskFreeBytes` and `diskFloorBytes`.
- `selectSlot` refuses with the new `DISK_FLOOR` code when the named slot, or every free candidate, sits on a node under the dispatch disk floor.
- New `fleet.worktrees.prune` method and `@farmslot/protocol/node/disk-volumes` subpath.
- `GatewayDoctorCheck.fixes` gives, for each node a `node-parity` check fails on, a typed `NodeParityFixAction` or the reason an operator has to act; `GatewayDoctorSection.machines` names the nodes compared. `nodeParityActionRefusal` rejects an action with an unsafe host, path or commit.
- Add the shareable `nativeDrop` view parameter: the drop previewed beside a native Chat session.
- Add the shared drop review contracts: note, element and text targets, layout findings and their record across versions, the static review grant, and strict validation of every message a review frame may send. Note formatting and send-receipt rules moved here from Command Center.
- Add review note intents (`ask`, `change`, `explore`). The review message now states the drop revision, explains the intents it uses, and gives a CSS selector for elements without an id.
- Add `drop.compare` with bounded line hunks, `DropItem.previous` for the last different revision of a slugged HTML or Markdown drop, and the shared `textDiffHunks` formatter.
- Add `workGraph.clone`, live plan editing rules, and the shared `#plan` guide copy and Co-Pilot draft request.
- Eval trials accept an empty `recipeLibraries` selection. `selectsNoRecipes` recognizes it, and eval run displays name that arm `No recipes`.
- `eval.trial.start` accepts `reviewMaxRetries` from 0 to 5, and trials, runs and experiment manifests keep it. A run's `fixTurn` record carries `retryCount`, the fix rounds that reached the worker.
- Added the `hold-for-promotion` completion policy, which keeps an autonomous run's commits local until a person promotes them.
- Added eval dataset contracts, the `eval.dataset.*` and `eval.archive.purge` methods, and optional rerun fields on eval trials and bench rows.
- Eval runs carry an operator-only `display` (source title, PR, Jira key, case, trial and recipe arm) that run list rows, titles and search use; blind fields and host paths stay stripped.
- Add `evalRunProvenanceView`, the operator-only eval reference model Command Center and Companion share (reference source, base and reference head, dataset, case, Skills source, harness and comparison eligibility), and `shortFamilyId`, which keeps the distinguishing hash of `experiment-…` family ids.
- Added `eval.coverage.preflight` (`EvalCoveragePreflightParams`, `EvalCoveragePreflightResult`): per-case `covered`, `missing-native-build` or `unverified` native build coverage, with each host's matched build or missing native fingerprint. `eval.experiment.create` and `eval.trial.start` accept `nativeCoverage: "skip"`.
- `eval.trial.start` accepts an optional `recipeLibraries` list. Result packages, experiment trials and `engineState.evalExperiment` record it as `EvalRecipeLibrarySelection`: the requested names, the resolved sources and, once the task is bound, the pinned content.
- `eval.trial.start` documents `transport` as defaulting to native for a runner that supports it.
- Shared eval suite launch builders, grouped live eval runs and fix-round counts for Command Center and Companion.
- Evals links carry the launch step and fix rounds, and open the matching Companion screen.
- Add the fleet health contract: `fleet.health.get`, `fleet.health.refresh`, the `fleet.health.updated` event, and shared severity, filter and label helpers.
- Link Companion's `/fleet-health` screen and Command Center's `#doctor` to each other, with the selected filter and expanded nodes.
- Add `projectFleetPRRepairWorktrees` to group materialized zero-slot PR repair worktrees by host with count, disk, TTL state, tier and prune guard.
- Session health no longer warns that a large session log risks a host crash: the log is shown as a plain size with what it costs, disk space and host startup time, and is flagged from 512 MB instead of 50 MB.
- A nearly full context is compacted when the runner supports it, also when the session log, spend or age is critical.
- `workTelemetry().journal` has no `percent` any more, and `NATIVE_SESSION_LOG_COST` holds the shared session log explanation.
- Add `sessionWorkLinkChipLabels`, `sessionDropCountLabel`, `resolveSessionWorkLinkDrops` and `dropKindBadge` so session cards show one drop count chip and Linked Work rows show each drop's label, kind badge and age.
- Add `drop.delete` (`DropDeleteParams`, `DropDeleteResult`), `DropItem.title` and `dropDisplayTitle`, which names a drop by its label, slug, file title, link address or first line.
- `sessionWorkLinkList` returns links to drops the farm no longer has as `expired`, apart from `rows` and the filter counts.
- `dropViewerPath` uses the drop id when the stored slug looks like a drop id, so the link never opens another drop.
- Add `sessionWorkLinkList`, which orders linked work newest first, counts it by kind and applies a kind filter and search for every client.
- `buildLivePlanSections` now reads PR monitors, backlog titles, chat decision cards and pinned Plan cards: rows carry CI counts, review rounds, a repo group and jumps to their PR and chat, follow-ups name the PR whose merge unblocks them, and Shipped Today counts merged PRs and sessions closed today.
- A Live Plan section reports how many rows it left out, so a full section never looks complete.
- Add `formatNativeQueuedHeader` and `nativeQueuedRowStatus` so queued follow-up strips show one `Queued (N)` count and hide the default `Queued for the next turn` status.
- Add `scope`, `failoverPriority`, `native.session.switchProfile` RPC types, and `account.switched` event for multi-subscription failover.
- Add `autoFailover` (`ask`, `same-runner-only`, `off`) to runs and `run.create`, the `auto_switched` fallback receipt outcome, and the optional Codex `authOverlay` on native profiles.
- Add `loginExpiresAt`, `authHealth`, `accountIdentity`, `quota.updated` session event, and fleet-deduplicated quota view helpers (`fleetDeduplicatedAccounts`, `formatAuthExpiryWarning`, `machineAccountAttention`).
- `eval.trial.start` accepts an optional `postFreezeDebrief` boolean (default false), kept on the run as `engineState.evalExperiment.postFreezeDebrief`.
- Share dataset, case, baseline and live bake-off selections in eval links.
- Session outline: add `curatedBookmarks`, about ten landmarks spread over a session. The operator's own messages come first, and messages from other agents and watches only where there is nothing else.
- Session outline: chapters found without a model are merged into about ten of even length on long sessions. Model-written chapters are unchanged.
- Remove the "Tool bursts" bookmark kind. Old links that still name it keep working.
- **Breaking:** the client-cache rail helpers mark any stop, not only bookmarks. `nativeRailBookmarkAt` is now `nativeRailStopAt`, `NativeRailMark.bookmarks` is now `stops`, and `nativeRailMarks` takes no gap: marks are always at least 20 px apart.
- Document that an explicit `acceptance.require: false` in a frozen terminal contract waives the acceptance ledger for a no-recipe eval trial.
- Native sessions and workbench rows carry an optional, bounded `observableWork` summary (progress, current step, open question, verified pass), and session creation accepts `observableWork`.
- `observableWork` on native sessions carries the optional named `steps` of a unit, at most 20.
- Add `native.session.work.read`, the shared Work Inspector view model and the `workPanel` view parameter.
- Observable Work summaries say whether their proof is verified or stale, and for which commit.
- Accept an optional `cwd` in `tmux.worker.createSession`, and remember the shown chat terminal in shared links.
- Add `ProviderUsageWindow` quota windows (primary/secondary, remaining/used percent, exact ISO `resetsAt`) to provider usage rows, explicit per-profile `seat` identity, per-runner `seats[]`, and optional `quota` on native account observations.
- Work graphs accept `session` nodes (`WorkNodeSession`: native session id, node, optional run, slot, role and label) whose status is a pure projection of native-session and run lifecycle (`projectSessionNodeStatus`).
- `WorkGraph.executionPolicy` adds the AFK goal envelope (`maxConcurrentSlots`, `waitPolicy: 'free-slot'`, `onFailure`, optional spend/duration caps and PR-monitor graduation) with approval metadata, a stable policy digest, and expansion and budget helpers.
- New `workGraph.goal.configure` and `workGraph.goal.activate` methods; `workGraph.addNode` takes `kind: 'session'`, `workGraph.updateNode` takes a `session` patch, and `workGraph.list` filters by `nativeSessionId`.
- Shared Live Plan panel model (`buildLivePlanSections`, `livePlanSessionTree`, `livePlanTargetRoute`, `resolveActiveAfkGoalGraph`) and chat skill helpers used by both Command Center and Companion.
- `copilot.configure` accepts `displayName` and `pinnedSkills`; `copilotDisplayName` defaults to `Co-Pilot`.
- Removed `parseAfkModePreference` and `serializeAfkModePreference`; AFK state now comes from the gateway goal.
- Added `workGraph.archive` / `workGraph.delete` contracts, the `held` envelope on AFK goals, shared node-view and goal-form models for both apps, plan cleanup helpers, a `pr` Live Plan target, and the `livePlan` view-link parameter. Shipped Today now counts only recorded merges.
- Live Plan marks an idle lane's PR links as `linked` and hides one only when a run of that same lane recorded its merge.
- Add bounded `WorkGraphCard` / `PlanCard` contracts, `workGraph.card.{upsert,remove,list,transition}` RPCs, and strict fail-closed `visual` HTML validation reusing ADR-073 `farmslot-card` limits.
- Derive session primary repo via `explicit repo -> cwd git repo -> sole linked PR repo -> project`, expose `secondaryRepos` on projected session/workbench contracts, and add shared GitHub PR URL parsing, repo matching, and `+N repos` / `+N PRs` badge formatters.
- `settings` card targets accept a registered `setting` key or `section`, and `#config` links carry `setting` / `section` through the shared view-link contract on Command Center and Companion.
- Add `SlotPickerPayload.queue` and shared `runSlotQueueWait` / `decisionNeedsOperator` helpers, so a run waiting for a busy slot displays as `Queued` instead of `blocked`.
- Add `selectVisibleActiveRuns`, the active runs a run list shows as rows, shared by the Command Center and Companion counts.
- `GatewayDoctorSectionId` includes `node-parity`.
- Add shared session rollover helpers (`planNativeSessionRollover`, `runNativeSessionRollover`, `describeNativeSessionRollover`), whose retries never start a second successor.
- Session health warns about the log only above 50 MB, no longer at exactly 50 MB, and handover briefs can list open child lanes.
- Add the expanded state of the visual proof section to run page links.
- Split running and failed inventory filters and estimate session cost using logged turn models.
- Command cards now show the output tail for runners that wrap text blocks in `{ content: [...] }` (Pi).
- Session health no longer expands for a mild warning on a compacting session whose prompt context is healthy; it starts as a quiet pill.
- A banner snooze now lasts the whole session (keyed by session id, not turn) until the session turns critical; snoozing a critical banner keeps the red pill.
- New `explainNativeSessionHealth` returns a headline, urgency, current metrics, per-signal reasons and what handover does, in plain English and compaction-aware.
- `describeNativeSessionHealth` takes the session and no longer claims every turn re-sends more history when compaction keeps context lean.
- Load only the first page of a long native session with `loadStartWindow`, show every page of `loadFromStart` as it arrives with its progress, and stop a running load with `cancelEarlierLoad`.
- `NativeSessionInfo` (and list rows) carry optional `journalBytes`, `turnCount` and `startedAt`, read from journal metadata and folded analytics only; `NativeContextFillMetrics` carries `journalBytes`, `turnCount` and `costUsd`.
- Add the session health model: `DEFAULT_NATIVE_SESSION_HEALTH_POLICY` (context 70/85%, journal 50/150 MB, cost $50/$200, age 24/72 h), `resolveNativeSessionHealthPolicy`, `evaluateNativeSessionHealth`, `nativeSessionHealthAction` (native compaction or handover), `buildNativeSessionHandoverBrief` (≤ 4 KiB) and dismiss-for-turn helpers.
- Add the `workbench` view parameter (`side`, `top`, `split`, `closed`) to slot and native session links, with `WORKBENCH_POSITIONS` and `WORKBENCH_POSITION_VIEW`.
- Add `fs.index` and `native.session.workspace.index`, which list every file of a workspace and then send only what changed. They replace `git.files`.
- Add a file name search (`@farmslot/protocol/workspace-files`) with ranked matches, highlights and `name:line:column`.
- A query that is dropped and observed again at once keeps its admission instead of failing with "Upstream observer admission changed before the read".
- Slot links that name recipe evidence (`recipeRun`, `recipeArtifact`, `recipeViewer`, `reviewDrawer=recipe`) resolve to the run's evidence. Shared recipe artifact links no longer need a slot.
- Add node build freshness (`current`, `behind`, `ahead`, `incompatible`, `unknown`) to `NodeInfo` with `buildSha`, `builtAt`, `runtimeBuild` and native-host skew fields, plus gateway build fields on `NodesListResult`; `versionMatch` keeps its breaking-floor meaning.
- Add `classifyNodeFreshness`, `nodeDriftDetail` and build formatting helpers shared by the UI and the CLI.
- A node is `current` only when every release compares equal; a node with a missing release is `unknown`.
- Add `operator.pins.get`, `operator.pins.set`, `operator.quickAsks.get`, `operator.quickAsks.set` and their `updated` events for lists kept per signed-in person.
- Add `operator.prefs.get`, `operator.prefs.set` and the `operator.prefs.updated` event for personal preferences, and the `client-setting` interactive card that proposes one of them.
- Added `native.session.setModel` to change a chat's model or effort between turns, with a `model.switched` event
- A session rollover can continue on another runner, model, effort and account profile, and its handover quotes the last messages
- `NativeSessionPrWatchTrigger` adds `feedback`, `changes-requested` and `conflict`. `NativeSessionWatch` adds `commentOnlyWakes` and `feedbackPausedAt`.
- Added `native.session.restoreFiles` and the `files.restored` event, which put the files of a turn back and undo that
- `native.session.create` takes an optional `workspace` with a `base` and a `branch`, to start a chat in a new worktree
- The session catalog reports `newWorktrees` and `fileRestore`, so clients hide both on an older gateway
- Native conversations page backwards from where they are: `loadEarlier`, `loadFromStart` and `loadOmitted` add older events to the loaded window, up to 20,000. They replace `readPage` and the saved output helpers.
- Add session bookmarks, a term index, chapters, the rail model and jump targets, shared by Command Center and Companion.
- Add `native.session.outline.get`, `native.session.outline.update`, the `native.session.outline.changed` event, and the preferences `chat.chapters.enabled` and `chat.chapters.model`.
- Add the `delta-only` QA delta policy, its recorded `replay-all` upgrade reasons and explicit `CARRIED_FORWARD` verdicts.
- Add the `carried_forward` suite non-execution reason and the `sign_off` QA profile flag.
- Native session rows can carry the configured project they work on (`project`: id, label, repository and exact slot), and `workPrEvidence` and `workSlotTarget` give Command Center and Companion one rule for the proof and Drops of a pull request and for the slot handoff.
- Add optional `scope` (`working-tree` | `branch`) and `baseRef` fields to native workspace changes/diff RPC contracts, expose `scope`, `baseRef`, and `availableBaseRefs` on `NativeWorkspaceChangesResult`, and isolate cache keys by diff scope with strict `baseRef` validation.
- The node link declares a `stdin` capability and carries private process stdin in the command envelope, outside the durable command.
- Added an optional `domain` to backlog items and their create and update inputs (`null` on update clears it), and `parseDomainName`, the check `run.create` and the backlog share.
- `capture-helper` path resolution skips candidates that are not executable regular files, such as a bundled binary installed at mode 0644 or a directory.
- Blind eval trials record `unprompted` while no worker has received their prompt, so a retry or a gateway restart still returns the slot by itself.
- Run watches wake on `needs-decision` by default, next to `done`, `failed`, `cancelled` and `archived`. Pass those four states explicitly for a watch that only fires when the run ends.
- Worker signal probes report `unreadable` when the slot could not be read, separate from `missing`.
- The worker terminal contract can carry `uncommittedOutput` for runs whose output is their working-tree diff.
- Added optional `baseTreeSha`, `scrubbedBaseSha`, and `scrubbedHeadSha` fields to `EvalProofSource` and validated them in `isEvalProofInput` for neutral scrubbed blind-proof commits.
- `DeviceControlRefusal` carries optional `details.untrustedReason`, and `untrustedGeometryText` turns it into operator guidance.
- Fleet health shows why a node streams simulators uncropped.
- Add shared chat composer helpers (`native-session-models/composer-extras`): large-paste detection and labels, quoted reply targets, and composing a message from its reply, pasted texts and typed text.
- Add `unansweredChoiceQuestions` and `formatUnansweredChoiceHint` so clients describe an incomplete choice card with the same words.
- Add `costEstimated` to native turn usage, so a session whose cost was quoted from a local price table shows as an estimate.
- `NativeWorkerSessionBinding.hostLogin` records that a native worker was launched on its host's own login rather than on a bound account.
- Replace `isNativeSessionHealthBannerVisible` with `resolveNativeSessionHealthBannerState` and `dismissNativeSessionHealthBanner` so both `warn` and `critical` banners collapse into a visible pill for the current turn (re-expanding on tap, next turn, or same-turn escalation to `critical`).
- Add `formatNativeSessionHealthPillLabel` and `formatNativeSessionHealthStripDetail` derived from the highest-severity health signal (e.g. `760 MB`, `92% ctx`, `$12.40`).
- Export `farmInstanceForHome` from `@farmslot/protocol/node/farm-paths` to map standard `.farmslot` and `.farmslot-dev` homes to their `--instance` names.
- Add the drop link messages (`parseDropLinksFrameMessage`, `dropLinksUrl`): what the frame of a previewed HTML drop may ask of the page around it.
- The `open` request of a previewed drop also covers the gateway's own `/#...` views, sent as their `farmslot://view/` address.
- Stop reporting model drift when only one side names the provider, such as `localsparks/DeepSeek-V4.1-Flash-1214` against `DeepSeek-V4.1-Flash-1214-s1234`. Two different providers still count as drift.
- Add the `node.link.resource.settle` contract: a gateway can ask a node which commands still hold a resource, wait for them and cancel one run's.
- Add `unmeteredTurns` to session usage: the number of interrupted turns its cost leaves out.
- Show the problem title, without a `Task:` label or backticks, for eval runs that stored a generic "Dev eval replay …" summary.
- Add optional `artifactBundle` to `EvalBlindTrial['firstOutput']` so frozen eval worker bundles stay linked on the run across subsequent judge captures.
- Add optional `phase` and `visualIntegrity` to `EvalMedia`, and optional `rejectedVisualEvidence` to `ResultPackageManifest`, so rejected eval visuals stay apart from valid ones.
- First reads of a chat's history start at its latest turn and go back only until the kept messages are complete, instead of paging the whole session from its first event.
- Opening a chat or reading a page of it may take 45 seconds before a client gives up (`NATIVE_CONVERSATION_TIMEOUT_MS`), longer than the gateway waits for the session's node.
- Replacing a large session is called **Replace session** everywhere, no longer "Roll over".
- `slotHasFleetIssue` no longer flags disabled slots, such as those on an unmounted volume, unless the slot is missing from the pool. A busy slot running a blind trial is healthy too; blind-trial isolation left on a slot that is not busy is still flagged.
- Added `isBlindTrialRepoBlocker` and `BLIND_TRIAL_REPO_BLOCKER_PREFIX` to tell blind-trial isolation apart from a real repo blocker.
- Added `isColdReadySlot`, `slotHealthHasFailure`, `slotHealthIsCold`, and `isSlotHealthValueFailed` so every client tells a slot whose simulator, emulator, or dev server is just off apart from one with a failed probe (`FAIL`, `sim:FAIL`, `emu:FAIL`).
- Added `slotHasFleetIssue` and `isFleetMachineUnhealthy` (with `failingProviderCliHealth`), so Companion Fleet and the Command Center Fleet Attention filter use the same rule for what needs attention.
- Session instructions can name the workspace file behind a symlinked instruction file (`sourceTargets`).
- Nodes declare `resolvesSimulatorViewer` when they pick the simulator viewer app themselves.
- Remove the `claude-acp` harness profile and attachment rule, and `FARMSLOT_CLAUDE_ACP_EXECUTABLE` from the blocked session variables: nothing reads it any more.
- `NativeSessionInfo` has `closedAt`, the time a native session became `closed`.
- Add `isFailedPrepareAttempt` and O(N) `partitionSupersededPrepareRuns` helpers to `@farmslot/protocol` for collapsing superseded failed `prepare` attempts under newer passing family siblings without changing `isActiveListRun` retention semantics.
- Raise `DROP_HISTORY_LIMIT` from `50` to `200`.
- `ParkedRunCommits` gains `ignoredVerified` and the prune reason `ignored`.
- Session health: age and spend alone no longer raise the banner. `resolveNativeSessionHealthBannerState` hides them, shows a growing log as a quiet pill on every runner, and expands only for context or a critical log. Add `actionableNativeSessionHealth`; `isQuietNativeSessionHealthWarning` no longer takes a session.
- Add `RECIPE_EVIDENCE_CLASSES`, `RecipeEvidenceClass`, `weakestEvidenceClass` in the portable acceptance contract, and an optional `evidenceClass` on recipe claims and acceptance ledger rows. The recipe coverage table shows it beside the proof mode.
- `Run.replayStartedAt` records when the latest step replay restarted a run, and `runElapsedTimeView` counts from it, so a replayed run no longer shows the time of its earlier attempt.
- `eval.trial.start` accepts `reviewMaxRetries: 0 | 1`. Trials and result packages carry the resulting `fixTurn`, separate from the first output.
- Add `captureLinks` to `RunRecordedEvidenceReview`: images of the selected package that the run's evidence manifest says cover a criterion, for display only.
- `native.session.work.read` accepts `unitId` and returns `history`, the session's newest units. Work summaries carry `unitCount`, the number of units finished as done, and sessions carry `lastTurnStartedAt`.
- Shared models decide when a finished unit shrinks to a chip and list the units of a chat for the Work Inspector.
- Add `searchSessions`, `sessionSearchRequest` and `sessionSearchAnswer` as the one session search for every client: hidden closed sessions stay hidden unless the query says `state:closed`, results come back best match first, and each hit can carry a cue such as `Matched branch feat/lead`. They replace `filterSessionsBySearch`, `sessionMatchesSearch`, `sessionSearchText` and `currentSessionSearchKeys`.
- `buildSessionControlPlaneView` takes a `ranked` flag that keeps search order through the Tree, Repo, PR / Work and Flat groupings.
- `native.session.search` accepts `prompt:` for opening-prompt text. The `openingPrompt` match reason is gone; `prompt:` hits report `prompt`.
- Add `laneDisplayTitle`, which puts the session name after a bare numbered lane label such as `Lane 248`.
- Add `native.session.cardReceipts.get` and `.update`, the `native.session.cardReceipts.changed` event, and a shared `CardReceiptSync` client, so a decision card settled on one device closes on the others.
- A decision card's key now comes from its turn and content (`interactiveCardKeys`), so the live conversation and any history page find the same receipt. Receipts this device stored under the older key are still read.
- Compare a stored reply with the previous one through native JSON serialization instead of hashing it character by character, which blocked the Companion JS thread for hundreds of milliseconds on each large session list.
- Agent contexts can carry `promptDeliveryNodeClockMs`, the prompt delivery boundary on the node's clock.
- `native.session.list` accepts `since`, the revision a reader holds, and can answer with only the rows that changed. The shared client cache uses it, so a session change costs a few KB instead of the whole list. Older gateways ignore `since` and still send the whole list.
- Add an optional `getAliasedArtifacts(maxBytes)` resource store read, so startup no longer waits for one request per saved report before it shows cached data.
- A saved-data read that fails during sign-out no longer keeps the signed-out account's saved data from being deleted.
- Nodes can advertise `ephemeral` and `streamWindow` in their node-link capabilities. A gateway then sends reads and terminal attachments as one request with an inline grant, and lets a stream have up to 1 MiB unacknowledged. Older peers keep the exchange they know.

## 0.97.0 - 2026-12-18

- **Breaking:** remove the `clip.push` and `clip.list` methods, the `Clip*` / `CLIP_*` / `clip*` aliases, `CLIP_GRANT_PARAM`, and the duplicate `clip` field on `DropPushResult`. Use the `drop` names.
- Co-Pilot attention covers every open decision card in the conversation, not only the latest turn. A card keeps attention active until a local receipt, its formatted reply, or a later card with the same id closes it; plain follow-up turns no longer clear it.
- `CopilotConversationAlertTracker.needsAttention` takes card receipts. It and `observe` follow the conversation reducer's deltas (`conversationDeltaReader`), so streamed chunks that cannot complete a card read no retained row. A chunk that can close a card fence, including one split as CR then LF, is evaluated in full.
- Add ADR-079 session hierarchy and work-link contracts (`NativeSessionHierarchy`, `NativeSessionPrLink`, `NativeSessionTicketLink`, `NativeSessionWorkLinks`) with canonical dedup, per-session caps that reject caller overflow, a durable, never-evicted overflow for auto links past the projected caps, and the `native.session.links.update` method.
- Accept optional `hierarchy` and `workLinks` on native session create and ensure, and project `hierarchy`, `workLinks`, and a 512-character `openingPromptSnippet` on session info and list rows.
- Reserve `FARMSLOT_NATIVE_SESSION_ID` so launch callers cannot override the server-injected session identity, and accept an advisory `nativeSession` claim on `drop.push` and `run.create`.
- Add `native.session.search` contracts (`NativeSessionSearchParams`, `NativeSessionSearchHit`, `NativeSessionSearchResult` with `matchReasons` and `elapsedMs`) and a parser for free text plus `repo:`, `pr:`, `ticket:`, `branch:`, `run:`, `artifact:`, `parent:`, and `state:active|closed` qualifiers.
- Add the shared session control plane view model: `Tree`, `Repo`, `PR / Work`, and `Flat` groupings, rolled-up status and attention counts, and promotion of children whose parent closed or is absent.
- Register the `sessionGroup` (default `hierarchy` omitted) and `sessionQuery` view URL parameters.
- Session clients share one search filter (`filterSessionsBySearch`, with `native.session.search` hits tied to their exact query) and one work-link model (`parseSessionWorkLinkInput`, `sessionWorkLinkItems`), so Command Center and Companion read `sessionQuery` and linked work the same way. A manual ticket link can carry its URL.
- Add `PARALLEL_READ_ONLY_FLOW_TYPES` and `canRunConcurrentlyOnSameTicket` helpers to model concurrent `review-pr` and `qa` execution on the same `(ticketOrPr, project)`.
- Add optional `liveUsage?: LiveSessionUsage` on `NativeSessionInfo`, shared `formatInlineLiveSessionCost` / `formatLiveSessionCostUsd` helpers for runner-agnostic exact vs estimated inline chat cost display (omitting local-free and unavailable), and `includeCost` option on `formatSessionAnalyticsPillLabel`.
- Breaking: `resolveSupersededCardEntryKeys` is replaced by `resolveSupersededInteractiveCards`, which returns replaced card indexes by entry key. A card is replaced only when a later card has the same identity (same `id`, else same kind and title), and only that card: other cards in the same message stay open. Free-text user turns and queued worker messages never replace an open card.
- Add optional `env` standalone session environment overrides to `NativeSessionCreateParams`, `supportsSessionEnv` to `NativeExecutionNodeDeclaration`, and shared `parseNativeSessionEnvEntry` / `normalizeNativeSessionEnv` validation with a denylist for reserved control-plane, transport, executable, and dynamic-loader variables.
- Add `native.session.subagent.read` (`NativeSessionSubagentReadParams`, `NativeSessionSubagentReadResult`) to read one subagent's activity as bounded, cursor-paged session events.
- Register the `subagent` and `subagentScope` view parameters for the native chat view, and add `viewScopedTextField` for a text selection that belongs to one view.
- `copilot.soul.get` and `copilot.soul.set` return the operator custom layer in `content` (empty when unset) and the bundled playbook in `defaultContent`.
- Added `copilotConversationNeedsAttention`, true while Co-Pilot waits on the operator for an approval or question, or has an unanswered choice, confirm, dispatch or review-gate card in its latest turn.
- Add optional `safeReadRoots` to `NativeSessionEnsureParams` and persist it on `NativeSessionInfo` so host-trusted bootstrap directories survive stop/resume and host rehydration.
- Add `config.sessionTransport.get` / `config.sessionTransport.set`: one gateway-saved default for new interactive sessions, `native` (Farmslot Chat, the default) or `tmux`.
- `roadmap.refine` and `backlog.refine` accept `transport` and report `transport` plus `nativeSession`; `refinementSession.get` reports a live Farmslot Chat refinement too.
- Recognize shared drop links and match web links to the selected gateway.
- Add gateway configuration methods for external file preview folders and support Markdown line-range anchors.
- Add `PackAutoUpdateStatus`, `PackAutoUpdateConfig`, `packs.autoUpdate.status` RPC method, `packs.autoUpdate.updated` event, and shared hook output parsing and doctor evaluation helpers.
- Add `deriveGatewayTlsPort` (`port + 1`) for the gateway's default TLS port.
- `GatewayListenInfo` carries the bound `tlsPort` and `tlsCertSans`. New `@farmslot/protocol/node/tls-cert-sans` (`certSanCoversHost`) and `@farmslot/protocol/node/tailscale-cli` (Tailscale binary lookup) are shared by the gateway and the CLI.
- Add best-effort macOS Spotlight suppression helper (`excludeDirFromSpotlight`) that writes `.metadata_never_index` only in non-git directories without following symlinks.
- `canSteerAllQueuedFollowUps` takes an optional `minItems` (default 2) so clients without a per-item Steer can steer a single queued follow-up.
- Add `native.session.workspace.resolve` and chat path helpers that find relative file paths in a message and the absolute directories named near it.
- Count UTF-8 bytes with the platform `TextEncoder` in `utf8ByteLength` (one shared implementation, also re-exported from the client cache). On a Pixel 6a (Hermes), byte counting inside one Back from a long streaming conversation drops from 111 ms with the per-character loop to 6-10 ms. Other callers (persisted cache entries, gateway responses sized in Companion) use the same helper; their speed-up was not measured separately.
- Add `EvalTrialStartParams.isolation` (`capsule` or `exposed`), `exposed` on blind trial provenance and experiment trials, and the `EvalTrialIsolation` record with its minute-zero `probe`.
- Add `EVAL_TRIAL_START_DEADLINE_MS` (60 s gateway admission deadline) and `EVAL_TRIAL_START_TIMEOUT_MS` (the client wait that outlasts it).
- Add `NativeSessionSummary` and `nativeSessionSummary()`: `native.session.list` rows omit `availableCommands` and `instructions`, which stay on session detail.
- Add `DEFAULT_STANDALONE_APPROVAL_MODE` (`bypass`), the approval mode a standalone native session gets when it names none.
- Add `recordedApprovalMode(info)`, which reads a saved session's policy and treats a journal without one as `ask`.
- Native workspace reads accept `mediaKind: 'pdf'` and return a bounded `directory` listing when the path is a folder.
- Breaking: `resolveSupersededInteractiveCards` replaces a card only when a later card carries the same explicit `id`; cards without an `id` are no longer replaced by a later card with the same kind and title.
- Add `isInteractiveDecisionCardKind`, and give each `ConversationArtifactItem` a `decisionState` (`open`, `pending`, `handled`, `dismissed`, `superseded`, `info`) and `receiptSummary`. A decision card with no local receipt reads as handled once a later user turn carries its formatted reply, so a card answered on one device shows as handled on the others.
- A reply is credited to a card only when exactly one card could take it, in event order (a card re-issued with the same `id` never takes an earlier reply, and the earlier reply never moves to another card); dispatch replies count too. Items carry the effective `receipt` (`receiptInferred` when it came from a reply) and `inferredCardReceipts` lists them so transcripts lock cards answered elsewhere.
- Add `countConversationArtifactDecisions`, `splitConversationArtifacts` and `matchCardReplySummary`; remove the unused `countConversationArtifacts`.
- A send-back (`send-feedback`) now carries a written `reason` as `selectionData.feedback` when the client sent no note, and a result `send-back` carries a `selectionData.feedback` note as its reason.
- `RunCreateParams.replaceFailed` asks `run.create` to archive blocking failed runs on the same ticket/PR first.
- Normalize legacy `#roadmap`, `#backlog`, and `#work-graphs` planning routes onto canonical `#plan?tab=ideas|queue|graph` view links while retaining all query parameters and Companion entity mappings.
- Default `EXECUTION_PLAN_TABS` (`DEFAULT_EXECUTION_PLAN_TAB`) to `graph` and add `buildMultiGraphOverview` / `isLiveWorkGraphStatus` shared projection helpers for Multi-Graph Canvas Overview.
- Add the `gateway.drain` and `node.drain` RPC contracts (`begin`, `status`, `cancel`), drain status and blocker types, the `NODE_DRAINING` refusal code, and `daemonUnavailable` on a node drain whose daemon is not connected.
- Add `cancelPending` to drain state: set while a node drain cancel waits for the daemon to acknowledge it.
- Add `holdId` to drain state and drain params: `begin` opens a hold with the caller's id (or a new one), and a `cancel` that names one cancels only that hold.
- Add optional `recipe.provider.packageAliases` (unique non-empty package names, requires `package`) to `ProjectRecipeProvider`, the recipe declaration validator, and `schemas/project.schema.json`, for a provider published under more than one package name.
- `prExecutionChoices` and `intersectPRExecutionProfiles` take an optional per-runner `defaultTransport` for workspace profiles that omit `transport`. New helpers: `executionNeedsDefaultReviewTransport` and `workspaceTransportLabel` (Farmslot Chat, CLI Terminal or Gateway default transport).
- Breaking: removed `productRunsFirst` and `productFamiliesFirst`. Run lists sort every lane together, so recent eval runs list by date with product runs.
- `selectRecentRunFamilyGroups` returns the newest families whatever their lane.
- Added `orderFamilyGroupsByRunList` to keep family groups in a sorted run list's order.
- Add runner-agnostic `LiveSessionUsage` contract on `Run.liveSessionUsage` with shared normalization, throttling (`>=60s` or `>=$0.05`), and final-receipt reconciliation helpers, plus optional `analytics` on `NativeSessionReadResult`.
- Add shared standalone waiting native session helpers (`isStandaloneNativeSessionWaiting`, `selectWaitingStandaloneNativeSessions`) and optional advisory sender fields (`senderSessionId`, `senderExecutionNodeId`) on `NativeSessionSendParams`.
- Define warm QA requests and prior run metadata for dispatch previews and runs.
- Add `containsCredentialLiteral` to detect credential literals in any key casing, form body, bearer header, PEM private key block, or a quoted string, escaped JSON or URL inside code.
- Add runner-agnostic HTTP 413 (`context-too-large`) classifier, native snapshot detector, optional `NativeSessionEvent.errorCode`, and `monitor_context_too_large` decision constants/actions.
- Add 0-slot long-term PR monitoring contracts, lazy detached-HEAD 3-tier repair profiles (`Tier A`/`Tier B`/`Tier C`), `prWatch.handoff`/`prWatch.escalate`/`prWatch.pruneWorkspace` RPC methods, and shared `#prs`/`#plan` view projections.
- Keep the checklists of separate turns that a runner started itself apart in chat history; the later one replaced the earlier.
- `RunEngineState.staleReceiptHold` marks a refused completion the engine is still sending back to its worker, with the `RetainedTrialEvidence` a blind trial's evidence was verified on. `isStaleReceiptSendBackHold` reads it, and `operatorRunView` leaves that hold's decision out of what a person sees.
- `RunEngineState.refusedTrialCleanup` records the slot teardown a refused blind trial still owes, so restart recovery can finish it.
- Add `queuedCardReplyReceipts` and `applyQueuedCardReplies` to mark cards whose reply still waits in the host queue as queued.
- Add `nativeSteerWaitingOnTool` to report the tool call a steered message waits on until the runner accepts it.
- Live session cost estimates use the corrected Opus 5.5 ($0.20) and Sonnet 5.5 ($0.10) cache-read prices.
- `NativeSessionInfo` gains `turnStartedAt`, `pendingRequestSince` and `queuedInputSince`; `PRPushAttention` gains the `native-stall` kind.
- Keep the gateway retry delay growing until a connection has lasted ten seconds, so a gateway that accepts and drops a client no longer causes a tight reconnect loop.
- Let a liveness check wait while frames still arrive, so a large reply on a slow link is not taken for a dead gateway.
- Stop unsubscribing held chats over a connection that is already gone.
- Remove `gatewayOfflineLabel`: whether to mention an outage is now `GatewayRecovery.outage`, with `GATEWAY_OFFLINE_LABEL` as its text.
- `nativeCommandLockSettled` releases a steered message once the host has recorded it as submitted and the conversation shows it, instead of waiting until the running tool call ends. The runner may still not have accepted it at that point; the host never sends it twice.
- `resolveNativeQueuedFollowUps` accepts a list of messages as `localCommand`, so a client can track several of its own queued messages.
- A reconnect's conversation reset keeps each unchanged event the reader already has as the same object, so chat timelines that reuse rows by event identity can keep those rows.
- Default `DEFAULT_PI_MODEL` to `litellm/deepseek-v4p1-flash-1214`.
- Add optional `ReviewDemotedCommentWarning` / `demotedLineComments` metadata on `ReviewGatePayload` and `RunReviewResult` to record well-formed inline review comments relocated into the review body when their line falls outside the RIGHT-side diff hunk.
- Add `@farmslot/protocol/node/service-log`: caps a service log in place (copy to `<file>.1`, truncate) and names the gateway log path.
- Reject `index_artifacts` entries whose `nodeId` does not match the indexing node during recipe validation.
- Command credential redaction (`redactCommandCredentials`, `redactStepOutputCommands`, `isSecretValue`) moves to `@farmslot/protocol`. `sanitizeRunForBundleExport` now applies it to the launch, CLI and failed-command outputs of each step, including those of older and archived run records.
- Add `resumesOnInput` to native session info: the session's host was lost, and its next message resumes it.
- Keep `resumesOnInput` on a native session until its resume has started.
- Expose the active queue count on native session list rows.
- `NodeDeployParams` gains optional `instance` and `nodeTokenFile`.
- `redactCommandCredentials` takes `{ shellCommand: true }` for text that is one shell line: unquoted shell operators then end a URL. `redactStepOutputCommands` uses it, so `https://host:8443||ALERT_TO=ops@example.net` is no longer read as a URL password.
- Add a worker continuation request and allow ID-only native reopen results.
- Add shared static-review pool eligibility helpers (`eligibleReviewWorkspacePools`, `reviewWorkspaceMachinePools`, `reviewWorkspaceCapacityLabel`, `isReviewCapacityRefusal`); an omitted `reviewWorkspaces` uses a host-memory default and `0` disables it.
- Queue items and `dispatch.queue.add` accept `reviewTeamId`.
- Reviewer result instructions say to omit `file` as well as `line` for a finding that concerns no single file.
- `@farmslot/protocol/scripts/native-proc-args.mjs` and `scripts/python.mjs` share the macOS exact-argv reader (KERN_PROCARGS2) and the stub-safe `python3` lookup, so other packages no longer copy them. Probes now run Python with `-I -S`, so the caller's `PYTHON*` variables and site packages cannot replace the stdlib modules they import.
- `WorkerSignalChecklistEvent` gains optional `caller`: the command that marked a review row.
- `NodeExecParams` gains an optional `stdin` field, and `NativeExecutionNodeDeclaration` gains `supportsExecStdin`.
- `recipe.provider.exactRevision` and `recipe.libraries[].exactRevision` opt back into exact-commit pinning.
- Slot recovery eligibility lets a pending recovery take over the cleanup of a done or failed run instead of refusing the slot.
- Export the interactive dev completion actions as `DEV_INTERACTIVE_COMPLETION_ACTIONS`.
- Add the node `storage` capability and the `NodeStorageReport` a node sends about unmounted slot disks. An unavailable slot's recovery status gives the reason instead of "Slot is disabled".
- test: allow the reviewed hosted task CLI resolution literal.
- Add optional `AgentContext.workerLaunchRunIds`: the earlier runs whose launch may have started a tmux worker that this run took over live.
- Add optional `abandonedNativeStates` metadata on `ReviewWorkspaceBinding` so stopped native worker state directories from fallback predecessors remain discoverable for workspace expiry cleanup even if an earlier transferred run record is deleted.
- Add optional `chainTotalCostUsd` to `ReviewChainMetrics` so review chains carry both per-generation incremental cost and cumulative chain total USD.
- Request the latest turns with `lastTurns` on standalone `native.session.read` calls.
- Add `getQueryInfo` and `queryCohortStats` fast paths to `ResourceStore` and memory store, skip full `listContent`/`listQueries` table scans when under budget in content and query retention, replace raw `acceptedJson.json` retention with a 64-bit fingerprint, add reread pacing to `copilot.status` and `task.progress`, and add a 15 s cooldown plus revision/version checks to `ContentPrefetcher`.
- Replace `JSON.stringify` keys and turn-usage equality checks in native timeline projection with fast string keys and structural primitive field comparisons.

## 0.96.0 - 2026-12-09

- Add optional `canReplay` on `PriorFamilyProof` to indicate when a qualified family ancestor has a stageable `recipe.json` and the project supports deterministic recipe replay, and add optional `sourceRunId` on `RecipeRerunParams` for zero-LLM family recipe staging.
- Complete bidirectional Companion <-> Command Center view-link route mappings (`/plan`, `/drops`, `/clipboard`, `/copilot`, `/work-graphs`, `/pr-automation`, `/workers`, `/native-file`, `/evidence/:runId`, `/dispatch-queue`) and export `companionRouteFromViewRoute` and `viewRouteFromCompanionLink` from `@farmslot/protocol/surfaces/view-links`.
- Extend `farmslot-card` `kind: "dispatch"` payload validation and reply formatting with optional backward-compatible `transport` (`native` | `tmux`), `executionTemplateId`, and `qaProfileId` fields.
- Register `#chat` and `#chat/...` as backward-compatible route aliases for `#native` in `normalizeViewRoutePath` so shared view links and Companion deep links validate and normalize seamlessly.
- Add optional `SessionModelUsage` (`modelUsage?: Record<string, SessionModelUsage>`) to `RunnerSessionUsage` and `NativeTurnUsage`, sum per-turn `costUsd` across multi-turn native sessions, and extend canonical reference rate cards for `composer-2.5` / `composer-2.5-fast`, `gpt-5.3-codex`, `claude-opus-5` / `claude-sonnet-5`, and `grok-4.5`–`4.7` while keeping unverified `-fast` and `auto` models unpriced.
- Add optional `hostUpdatePending` field to `NativeSessionInfo` and `NativeSessionExecutionNode` so UIs can surface pending native host runtime refreshes without breaking older clients.
- Add stacked-PR auto-restack/retarget protocol contracts (`isStackedPrEdge`, `WorkEdge.inheritBranchBase`, `EdgeEvidence.headSha`, `StackedRestackContext`, `QueueRestoreTrigger` & `DetachedWatchDeltaKind` `'restack' | 'retarget-base'`) and `workGraph.proposeStackSplit` RPC contracts (`WorkGraphProposeStackSplitParams`, `WorkGraphStackSplitProposal`, `WorkGraphProposeStackSplitResult`).
- Add optional `repository?: boolean` field on `GitStatusResult` (`false` when the workspace directory is not inside a git work tree; omitted or `true` for normal git repositories).
- Add canonical `subagent.started`, `subagent.updated`, `subagent.completed`, and `subagent.failed` native session events, strict spawn-only tool detection, `activeSubagentCount`, inherited parent model resolution, live activity summary formatters, and zero-double-counting subagent token/cost accounting.
- Add `Methods.NATIVE_NODE_LIST_DIR` (`native.node.listDir`) RPC types (`NativeNodeListDirParams`, `NativeNodeListDirEntry`, `NativeNodeListDirResult`) and optional `allowedRoots` on `NativeSessionExecutionNode` and `PoolConfig`.
- Add optional `ignored?: boolean` flag to `NativeWorkspaceListResult` entries so native workspace file trees can visually differentiate git-ignored files and directories.
- Coalesce parent assistant `text.delta` and `thinking.delta` segments across interleaved background subagent tool and automatic approval events in `nativeTimeline` and `reduceNativeConversation` so `farmslot-card` blocks (including `visual` HTML cards) stay intact while genuine parent tool calls still split messages.
- Add `'resume'` mode to `CopilotStartParams['mode']` so Co-Pilot sessions can be explicitly resumed in place without creating a new conversation UUID.
- Export shared browser quarantine marker constants (`BROWSER_DETACHED_LAUNCH_UNPROVEN_FILENAME` and `BROWSER_VALIDATION_QUARANTINE_PREFIX`) from `@farmslot/protocol/node/farm-paths`.
- Use macOS `sysctl net.inet.tcp.pcbcount` as a sound kernel-wide upper bound when unprivileged `netstat` returns empty output, avoiding false `unknown` TCP warnings while failing closed if `pcbcount` is unreadable.
- Narrow pack portability validation to skip human documentation and HTML files (`README*`, `CHANGELOG*`, `docs/**`, `*.html`) and scope multi-project pack repositories to `pack.json`, `projects/**`, and hook-referenced scripts while keeping full portability checks on manifests, project configs, templates, fixtures, scripts, and symlinks.
- Add optional gateway-derived `resolvedByPrincipalId` and `resolvedByPrincipalGeneration` fields to `RunDecision` to record the authenticated principal that resolved a decision.
- Evict older front events from the bounded native conversation projection before recording mid-message omissions on live streaming `text.delta` and `thinking.delta` chunks, preventing premature truncation of active assistant responses in long multi-turn sessions.
- Add optional `webhooks.allow_fork_prs` boolean to `ProjectConfig` (default `false`) to allow projects to explicitly opt in to legacy GitHub webhook auto-dispatch for external fork pull requests.
- Tighten `runListRow` to omit detail-only run fields (`dispatchRequest`, acceptance contracts, debriefs, `parkedCommits`, `attemptLog`, `artifactBundle`) and add opt-in `view: 'summary'` projections (`runListSummaryRow`, `decisionListSummaryItem`) for `run.list` and `decision.list`.
- Support `runListRowView` in the shared client cache, eliminate redundant `'stale'` notifications in `resource-events`, compute O(chunk) exact UTF-8 byte deltas for streaming `tool.output.delta` chunks, and advertise `terminalWrite: 1` on `NodeLinkCapabilities`.

## 0.95.0 - 2026-12-08

- Add normalized `context.compacted` native session event (`NativeSessionCompactionEvent`), lifetime lane counters (`totalTurns`, `totalUserMessages`, `totalAssistantMessages`, `compactionCount`, `compactionTokensReclaimed`, `latestCompaction`) on `NativeSessionAnalyticsAccumulator` / `deriveNativeSessionAnalytics` / `formatNativeSessionAnalyticsDisplay` with `boundaryId` deduplication against `session.contextCompactions`, inline backward history loading (`loadEarlier` / `loadFromStart`) on `NativeConversationCache`, and `compaction` timeline entries with `formatCompactionDividerText`.
- Add interactive work-graph mutation RPCs (`workGraph.upsertEdge`, `workGraph.reorderLane`, `workGraph.addNodesBatch`), endpoint-based `workGraph.removeEdge` params, `WORK_GRAPH_ERROR_CODES`, `published` edge `trigger: 'pr-opened'` + `EdgeEvidence.headBranch` + `isStackUnlockCondition`, `WorkGraph.pinned` / `defaultForProject`, and `WorkNode.pinnedSlotId` / `laneOrder` contracts.
- Add `PriorFamilyProof` contract and optional `TaskProgressResult.priorFamilyProof` display hint for earlier PR/family acceptance proof when strict publish-gate inheritance does not apply.
- Reject empty or whitespace-only `switch.value` and `switch.equals` during static recipe validation (`recipe.invalid_switch`) while keeping template values deferred until parameter resolution.
- Register `#plan`, `#drops`, canonical route aliases (`sessions`, `clipboard`, `violations`), and missing URL query/state parameters (`session`, `nativeMarkdownView`, `slotChatMode`, `slowest`, `reviewSequence`, `reviewSequenceContext`, `drop`) in `@farmslot/protocol/surfaces/view-links`, and add `PRIVATE_VIEW_QUERY_PARAMETERS` plus `sanitizeShareableViewRoute` with OTA-skew fallback support.

## 0.94.0 - 2026-12-07

- Export `isAutomaticApprovalResolution`, `isSettledNonDeniedApprovalResolution`, and `isRoutineTurnCompletedStatus` from `@farmslot/protocol/client-cache`, and fold automatic bypass approval resolutions inside the finished turn's `work` fold in `nativeTimelineRows` without inflating tool counts.
- Add optional `domains?: string[]` to `ProjectRecipeLibrary` (`recipe.libraries[]` schema and `validateProjectRecipeConfig`) and export `libraryAppliesToDomain` so project recipe libraries can be scoped consistently to specific domains.
- feat(protocol): add `slot.captureScreenshot` RPC method, `SlotMethods.captureScreenshot`, and typed `SlotCaptureScreenshotParams`/`SlotCaptureScreenshotResult` contracts.
- Add ADR-075 Phase 1 slot multiplexing contracts: parked WIP snapshot metadata (`wipRef`, `wipSha`, `baseSha`) on `MachineParkWorkspace`, deferred `restore` priority lane fields (`kind`, `restoreRunId`, `restoreTrigger`, `restoreMachineId`, `pendingDecisionResolution`) on `QueueItem`, `restorePending`/`restoreQueueItemId` on `MachineParkRecord` and `GateParkView`, optional `waitPolicy` on `ProjectResourcePostureConfig`, and deferred-restore response fields on `RunResolveDecisionResult` and `MachinePauseRestoreResult`.
- Add ADR-075 Phase 2 slot multiplexing contracts: `detachedCiWatch`, `detachedWatchDelta` (`DetachedWatchDelta`), `reloadTier` (`MachineParkReloadTier`), and `warmAffinityRetained` on `MachineParkRecord`/`Run`/`GateParkView`, plus gateway-owned `verifiedAttestationReceipt` (`QueueVerifiedAttestationReceipt`) on `QueuePendingDecisionResolution`.
- Add pure ADR-075 Phase 3 execution-plan projections in `@farmslot/protocol` (`buildSlotMultiplexerSummary`, `buildAfkDigest`, and `AFK_MODE_DEFAULTS`) exported from both `@farmslot/protocol` and `@farmslot/protocol/client-cache`.
- Add canonical centralized feature flags registry (`FEATURE_FLAG_DEFINITIONS`, `resolveFeatureFlags`, `sanitizeFeatureFlagOverrides`, `isFeatureFlagBlockedByDependency`, `listFeatureFlagsForSurface`, `defaultFeatureFlags`) with `localOverrides -> remoteOverrides -> defaultEnabled` precedence and transitive `dependsOn` enforcement.
- Extend `Clip` and `ClipPushParams` with sandboxed `artifact` clips (`text/html`, `image/svg+xml`, `text/markdown`, `image/png`, `image/jpeg`, `image/webp` up to 5 MiB), `sourceKind`, `tags`, canonical `slug`, future-ready `visibility`, and clip artifact validation/path helpers; raise `CLIP_HISTORY_LIMIT` to 50.
- Allow allowlisted Farmslot deep-link schemes (`farmslot://`, `farmslot-dev://`, `farmslot-development://`, `farmslot-preview://`) in `clipLinkUrl`, add `clipLinkTarget` / `isFarmslotDeepLinkUrl` / `clipTextLinkParts`, and keep untrusted schemes strictly rejected.
- Add allocation-free `utf8ByteLength` helper and optional `StoredResourceQuery.serializedData` pass-through in the client cache so persistent stores avoid redundant JSON parse/stringify round-trips.
- Coalesce high-frequency native conversation streaming delta notifications (`text.delta`, `thinking.delta`, `tool.output.delta`) on a 60ms window with immediate flush on resets, terminal frames, and turn/status changes; batch `resource.changed` notifications, skip redundant `fetchEntry` start notifications when cached data is unchanged, add side-effect-free `cache.peek()`, and debounce pushed entity-view persistence with immediate flush on background/dispose.
- Add configurable contextual Quick Asks registry and helpers (`DEFAULT_QUICK_ASK_PRESETS`, `resolveQuickAsksForContext`, `listAllQuickAskPresets`, `sanitizeQuickAskConfig`, `addCustomQuickAsk`, `updateQuickAskPreset`, `toggleBuiltInQuickAskHidden`, `deleteCustomQuickAsk`, `resetQuickAskConfig`) exported from `@farmslot/protocol` and `@farmslot/protocol/quick-asks`.
- Add typed `copilot.soul.get` and `copilot.soul.set` RPC methods, result/param contracts, `MAX_COPILOT_SOUL_BYTES` (16 KB), and client-cache registration for managing Co-Pilot's `SOUL.md`.
- Add typed `copilot.memory.get`, `copilot.memory.set`, and `copilot.memory.append` RPC methods, contracts, `MAX_COPILOT_MEMORY_BYTES` (4096), and memory-only client-cache registration for opt-in curated Co-Pilot memory (`MEMORY.md`).
- Raise `MAX_COPILOT_MEMORY_BYTES` from 4096 to 16384 bytes, add `MAX_COPILOT_HANDOVER_BYTES` (4096) and `DEFAULT_COPILOT_HYGIENE_POLICY`, and extend `CopilotRuntimeSession`, `CopilotConfigureParams`, and `CopilotStartParams`/`CopilotStartResult` with rollover policy, rollover history metadata, and explicit `mode: 'rotate'`.
- Add optional `repo` and `knowledge_path` fields with relative-path validation to `ProjectRecipeLibrary`, widen `KnowledgeDestination` with `domain?: string` and `source: 'recipe_library'`, and export `isValidKnowledgeRelativePath`, `isValidKnowledgeRepo`, `normalizeKnowledgeDomain`, and `parseKnowledgeDestinationConfig` for flat and domain-aware (`by_domain`/`default`) knowledge routing (rejecting unknown keys and non-contained paths such as `.`/`..`, absolute paths, backslashes, or control characters).
- Add `@farmslot/protocol/artifact-tree` shared directory tree, multi-term search, file-type classification, attempt grouping, key-file selection, ancestor path reveal, and match highlighting used consistently across Command Center and Companion.
- Add typed `project.integrationStatus` RPC method, L1-L5 maturity contracts (`ProjectIntegrationCapabilityId`, `ProjectIntegrationCapabilityStatus`, `ProjectIntegrationCheck`, `ProjectIntegrationMaturity`, `ProjectIntegrationMaturityResult`), and client-cache query registration.
- feat(protocol): add `SlotManualReservation` contract on `SlotStatus`, `slot.claimManual` and `slot.releaseManual` RPC definitions, and shared manual-reservation eligibility helpers (ADR-076 Phase 1).
- Add `HarnessCapabilities` and `HarnessProfile` contracts with optional `harnessProfile` receipts on runs, eval packages/trials, benchmark records, and runner catalog payloads, plus `(Harness × Model)` benchmark rollup grouping and view-state fields.
- Prefer in-repo `packages/capture-helper/native/capture-helper` and `@farmslot/capture-helper/native/capture-helper` ahead of legacy `@siteed/capture-helper` and `PATH` fallbacks while preserving explicit env override precedence.
- Add `visual` interactive card kind (`InteractiveVisualCard`) with strict title/summary/HTML-byte/height bounds plus shared offline CSP srcdoc builder (`buildVisualCardSrcDoc`), bridge message validator (`parseVisualBridgeMessage`), and annotation prompt formatter (`formatVisualAnnotationsPrompt`).
- Add shared native session context fill meter helpers (`resolveNativeSessionContextFill`, `buildContextFillMetrics`, `resolveModelContextWindow`, `computeContextFillTone`, `formatContextTokens`, `formatContextBreakdownLine`) in `@farmslot/protocol/client-cache`.
- Add pure, side-effect-free `peek(target)` to `NativeConversationCache` so UI surfaces can inspect cached native session liveness and pending requests without allocating cache entries.
- Add `NativeSessionOpeningPrompt` and `NativeSessionInstructions` protocol types (`openingPrompt` on `NativeConversationReset`/`NativeConversationSnapshot`, `instructions` on `NativeSessionInfo`), pure shared helpers in `@farmslot/protocol/native-session-models/session-origin`, opening-prompt preservation across `reduceNativeConversation`, and backwards-compatible `resolveOpeningPrompt` fallback on `NativeConversationCache`.
- Add `native.session.editQueued` and `native.session.steerAllQueued` RPC methods, capability flags (`editQueued`, `steerAllQueued`), `NativeCommandReceipt.mergedIntoCommandId`, and shared queued follow-up helpers (`coalesceNativeQueuedTexts`, `canSteerAllQueuedFollowUps`, `inlineEditable`, and authoritative cross-client receipt text sync).
- Extend `NativeCommandReceipt` with optional bounded queued-preview fields (`text`, `textTruncated`, `attachmentCount`) populated only for active unsubmitted queued commands while keeping `NativeCommandObservation` passive-safe; add shared `@farmslot/protocol/native-session-models/queued-followups` helpers (`NATIVE_QUEUED_TEXT_MAX_BYTES`, `isNativeReceiptActivelyQueued`, `boundNativeQueuedReceiptText`, `summarizeNativeQueuedFollowUp`, `resolveNativeQueuedFollowUps`, `formatNativeQueuedAttachmentCount`, `formatNativeQueuedTruncatedNotice`).
- Add shared live session analytics engine (`@farmslot/protocol/native-session-models/session-analytics`) with `NativeSessionAnalyticsAccumulator`, `NativeSessionSubagentMetric`, `deriveNativeSessionAnalytics`, runner-safe usage deduplication (cumulative ACP cost vs per-turn `costUsd`, multi-step `turn.usage` vs `turn.completed`), cache efficiency, compaction savings, subagent tracking, and cumulative `analytics` preservation across `reduceNativeConversation`.
- Add shared native session liveness & staleness derivation helpers (`deriveNativeSessionLiveness`, `summarizeNativeSessionLiveness`, `deriveNativeSessionLivenessFromSummary`, `formatRelativeLivenessAge`, `NativeSessionLiveness`, `NativeSessionLivenessSummary`, `NativeSessionLivenessTone`) in `@farmslot/protocol` (`@farmslot/protocol/native-session-models/session-liveness`), and track `NativeConversationSnapshot.lastEventAt` across merged streaming deltas in `reduceNativeConversation`.
- Add `NativeSessionAdvertisedCommand` and optional `availableCommands` on `NativeSessionInfo` / `NativeSessionEvent`, plus `mergeSlashCommandCatalog`, `isKnownSlashCommandDraft`, expanded skill/command matching, and native `/compact` routing in `@farmslot/protocol/native-session-models/slash-commands` (note: widens `NativeSlashCommandSpec.id` from `NativeSlashCommandId` to `string` and `command` to `` `/${string}` `` to represent dynamic skills and runner commands).
- Extend `NativeWorkspaceReadResult` with optional media metadata (`encoding`, `mimeType`, `mediaKind`, `sizeBytes`, `truncated`, `totalLines`) for raster image, SVG, audio, and video previews, and add `noSymlinks` to `NodeFsPathParams`.
- Enrich `NativeSessionSubagentMetric` with optional `model` and `description` extracted from `invoke_subagent` and `Agent`/`Task` calls, prefer explicit `role`/`Role`/`name` over `description` for subagent labels, and settle still-running subagents on `turn.completed` (including interrupted/failed turns).
- Register built-in `pi-farmslot-v1` harness profile alongside `pi-stock`, add `harnessProfile` to `RunCreateParams`, and expose `harnessProfiles` in runner model catalogs.
- Export first-class `Drop*` protocol types, constants, path helpers (`/drops/<slug>`), and `Methods.DROP_PUSH` / `Methods.DROP_LIST` (`drop.push`, `drop.list`) while retaining all legacy `Clip*` types and `clip.*` method aliases for backwards compatibility.
- feat(retrospective): add `'batch-extracted'` (`RETROSPECTIVE_BATCH_EXTRACTED_ACTION`) to `RetrospectiveActionId`, `RunResolveDecisionParams.actionId`, `DecisionResolveParams.actionId`, and `RunDecision.resolvedAction`; allow it in `isAllowedRunDecisionAction` exclusively on retrospective decisions and export `retrospectiveResolvedActionPresentation` for distinct UI badges.
- Add optional `name` on `NativeSessionInfo` and `NativeSessionCreateParams`, `native.session.rename` RPC (`Methods.NATIVE_SESSION_RENAME`), and shared `normalizeNativeSessionName` validation (ADR-074).
- Add shared orchestrator notification policy in `@farmslot/protocol/notification-prefs` (`NotificationCategory`, `NotificationPreferences`, `NOTIFICATION_CATEGORY_DEFINITIONS`, `NOTIFICATION_SNOOZE_PRESETS`, `defaultNotificationPreferences`, `sanitizeNotificationPreferences`, `isNotificationSnoozed`, `shouldDeliverNotification`) with seamless migration from legacy Command Center and Companion alert preferences.
- Export `nativeSessionSupportsSteer` and `isArchivableRun`, enable interrupt-backed steer availability in `nativeSteerAvailable`, and render an interrupting delivery label for queued steered receipts.
- Add `GatewayVoiceSttCapability` and `VoiceTranscribeResult` protocol types and expose optional `voiceStt` capability metadata on `GatewayStatusResult` and `GatewayAuthConnectResult`.
- Add optional `allowExternal?: boolean` on `NativeWorkspacePathParams`, `NativeWorkspaceExternalSource`, optional `externalSource` metadata on `NativeWorkspaceReadResult`, and `native.session.workspace.read` client-cache param normalization for read-only external file previews.
- Add shared `@farmslot/protocol/format`, `@farmslot/protocol/native-session-models/*`, `@farmslot/protocol/unified-diff`, `@farmslot/protocol/configuration-resources`, and `@farmslot/protocol/recipe` runner UI option helpers to deduplicate cross-app formatting, native session display/streaming/artifact/slash-command models, configuration reads, and unified diff parsing.
- Add shared `@farmslot/protocol/t3-links` (`path`, `file-links`, `markdown-links`) and `@farmslot/protocol/run-posture` (`resource`, `gate`, `gate-state`) subpath exports to deduplicate cross-app path/link parsing and ADR-054 run resource-posture / human-gate domain logic.
- Add shared pure helpers for interactive card summaries, execution plan filtering/labels, decision type labels, ops-dock run/decision sorting, and run status/step display marks to eliminate cross-app duplication.
- refactor(protocol): decompose `contracts/runs.ts` into cohesive domain contract modules under `contracts/runs/` while preserving 100% of public exports from `@farmslot/protocol` and `@farmslot/protocol/contracts/runs`.
- refactor(protocol): decompose `client-cache/cache.ts` into cohesive, acyclic submodules under `client-cache/cache/` while preserving 100% of public exports and runtime cache semantics.
- feat(protocol): extend canonical performance observability (`PerformanceRecorder` and Prometheus export) with `setGauge`, process memory/active-WS-client gauges (`farmslot_process_rss_bytes`, `farmslot_process_heap_used_bytes`, `farmslot_ws_clients_active`), and event-labeled outbound broadcast counters (`farmslot_ws_broadcast_frames_total`, `farmslot_ws_broadcast_bytes_total`).

## 0.93.0 - 2026-12-02

- Export `RECIPE_REDACTED_PARAM_KEY_PATTERN`, `RECIPE_PUBLIC_PARAM_KEY_PATTERN`, and `isRedactedRecipeParamKey`, and reject redacted parameter names when `rejectRedactedParamKeys` is enabled in `validateRecipeParamsSchema` or `lintRedactedParams` is enabled in `validateRecipeDocument` / `validateRecipeWithManifest`.
- feat: add `safetyTier`, `unavailablePolicy` (`skip` | `fallback`), `fallbacks`, `activeFallback`, and `providerStatus` to Co-Pilot runtime contracts
- Fall back to `/usr/sbin/lsof -nP -iTCP` on macOS when unprivileged `netstat` returns an unreadable or empty socket table, and add optional `title` support on `NativeSessionTool`.
- Add optional `PostPrCreateHookState` on `RunEngineState.publishGate` to persist `hooks.post_pr_create` completion and verified changelog-only adopted HEAD across finalize replays.
- Change `DEFAULT_PI_MODEL` from `'grok-4.7'` to `'litellm/deepseek-v4p1-flash'` (Consensys LiteLLM DeepSeek V4.1 Flash) while leaving `DEFAULT_GROK_MODEL` unchanged at `'grok-4.7'`.
- Register `pausedDevicePanes` in `VIEW_STATE_PARAMETERS` and the repeatable shared-view query parameter allowlist so `#devices` preserves paused pane standby state across reloads and Back/Forward navigation.
- Add `media`, `diff`, `review-gate`, and `confirm` interactive card kinds to `farmslot-card` v1.1 with strict relative artifact-path validation, clamped diff snippets, `tab: 'diff'` semantic deep-link targets for runs and slots, and unified `formatInteractiveCardResponse` helpers.
- Add password sign-in exchange params, the unauthenticated `signIn` hint, and one shared reader for a typed password, pairing code or token.
- Add the `readiness` `gateway.doctor` section id.
- Add shared multimodal native chat attachment protocol (`native.session.attachment.upload`, MIME/size/count limits, `attachments` on `native.session.send` and session events, and unified runner/model multimodal capability classification).
- Add shared `farmslot-card` interactive card schema (`choice`, `dispatch`, `navigate`), extensible kind parser registry, typed semantic deep-link resolvers, lifecycle phase helpers, and reply formatters.
- Register `nativePanes` in `VIEW_STATE_PARAMETERS` and shared view-link repeated query parameters so inline native session tiles in `#sessions` synchronize with shared URL state and browser history.
- Add `thinking.delta`, `tool.output.delta`, and `turn.usage` native session streaming events, client-cache coalescing and 32 KB live tool output tail bounding, and shared timeline/thinking/usage view helpers.
- Added `Methods.TERMINAL_SCROLL` (`terminal.scroll`) and `Methods.TERMINAL_WORKER_SCROLL` (`terminal.worker.scroll`) RPC methods, command-method registrations, scroll parameter types (`TerminalScrollDirection`, `TerminalScrollParams`, `TerminalWorkerScrollParams`, `TerminalScrollResult`), and `validateTerminalScrollParams` / `clampTerminalScrollLines` (`1..50`) helpers for native tmux copy-mode scrolling without injecting escape sequences into the pane.
- Add node/user-local GitHub owner-to-account routing helper (`@farmslot/protocol/node/github-account-routing`) reading `<FARMSLOT_HOME>/github-accounts.json` and `FARMSLOT_GITHUB_ACCOUNTS_BY_OWNER` without storing usernames in shared `project.json` files.
- Export `MAX_PAIRING_PROFILES` and extend `PairingCandidate` with `kind: 'public'` plus optional `viaProxy`, `directTls`, and `servesUi` metadata to distinguish proxied HTTPS/Tailscale Serve, `/ws`-only mounts, and direct TLS pairing candidates.
- Add optional `handoffSourceReleasedAt` to `NativeWorkerSessionBinding` so repeated cancellation of a stopped handoff destination converges without re-querying a retired source run.
- Honor `FARMSLOT_NODE_DIR` and `.farmslot-dev` hints (`FARMSLOT_HOME`/`FARMSLOT_STATE_DIR`) when resolving legacy remote node install directories in `legacyRemoteFarmPaths`, without altering `home` (`slotFarmHome`).
- Added `stripClientTerminalReports` and optional `TerminalInputDelivery` (`'pty' | 'pane'`) metadata on `TerminalModePayload` and `TerminalWorkerSubscribeResult` so gateways and terminal views can identify pane-directed input streams and strip automatic terminal-client protocol replies (DA1/DA2/DA3, XTVERSION, DECRQSS, DECRPM, CPR/DSR, OSC color queries, DEC 1004 focus events, and SGR/X10/URXVT mouse reports) while preserving user keystrokes and bracketed pastes.

## 0.92.6 - 2026-11-30

- Add `SlotFixtureOverrides` / `SlotTemplateVars` with shared validators for per-slot `fixture_overrides` and `vars`; `PoolConfig` slots and `SlotConfigUpdate` carry them.
- Recipe parameters accept "3" or 3 interchangeably: a value is converted to the number, integer, boolean or string type its schema declares when only that reading is valid, for CLI input, call parameters and typed templates alike.
- Add `NodeLinkPriority` and `NodeLinkCapabilities.priority` so cleanup and control commands carry transport-level priority across node admission without altering durable command envelopes.

## 0.92.5 - 2026-11-29

- Add `MachineDispatchPolicy` (`PoolConfig.dispatch`, `SlotStatus.machineDispatch`) for per-machine dispatch priority and run caps.

## 0.92.4 - 2026-11-29

- `ReadyGatePrPackage.operatorSelectedEvidence` marks a package whose evidence selection the operator chose, so package rebuilds keep that selection, an empty one included.
- Add optional `skillsSourceOverride` and `skillsRef` to `EvalTrialStartParams`.
- Native turn events carry runner-reported usage (`NativeTurnUsage`), and Gemini model families have API reference prices (`geminiReferenceCostUsd`) so Antigravity runs show an API-equivalent cost; unlisted or prompt-tiered models stay unpriced.
- `run.get` returns `retainedArtifactsOffline` when a run's retained artifacts sit on an unmounted archive volume.

## 0.92.3 - 2026-11-28

- Register the `agy` runner alias for `antigravity` and add optional `modelLabels` and `nativeOnly` metadata to `NativeRunnerOption`.
- Share runner configuration error presentation for clients that read native account profiles.
- Allow capable nodes to receive trusted native executables on registration and advertise shared account observations.
- Add `RUNNER_AUTH_REQUIRED` to `PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES` so unauthenticated native runner refusals surface as actionable review launch rejections.
- Add portable `SkillsSourceOverride` / `SkillsSourceOverrideProvenance` contracts, fail-closed path/ref validators, and optional `skillsSourceOverride` provenance on `ExecutionTemplateReference`, `TemplateProvenance`, `Run`, `RunCreateParams`, and `SlotPrepareParams`.
- Support custom debrief prompt metadata (`source`, `path`), clean-run workflow candidates, `ProjectDebriefConfig`, and execution-template debrief override fields.
- Expose the active conversation subscription to clients so they can reconcile pending actions after reconnect.
- Preserve `observedAt` when persisting and hydrating stored native conversation snapshots so offline saved-age indicators remain accurate after cold restart.
- Format protocol RPC and skills-source-override test files with Prettier.

## 0.92.2 - 2026-11-27

- Add the learnings v1 format (ADR-026 Amendment 4): `parseLearnings`, `LEARNINGS_V1_FORMAT`, `decideLearningKind` and `learningConfirmationIsOutside`, also at `@farmslot/protocol/contracts/learnings`. A file opts in with `# Learnings v1`; other files stay free text.
- `LearningsAntipatternDraft` gains optional `targetSection` and `proposal` (a `ReviewRuleProposal`).
- Stream retained run recordings and support seeking with short-lived playback URLs.
- Share the versioned task debrief contract and JSON Schema with CLI and gateway consumers.
- Expose the bound review skill round on review workspaces and its number, mode and changed files on saved review results.
- `slotRecoveryEligibility` reports a busy slot's named protection (an unconfirmed closeout, a parked predecessor) before its busy state. A busy slot with no named protection reads "Slot is returning to idle" while an ownerless recovery runs, and "Slot is busy for an unfinished run" otherwise, rather than "Slot is working".
- `NativeExecutionNodeDeclaration.supportsSessionArchive`, and `NATIVE_SESSION_ARCHIVE`, `NATIVE_SESSION_ARCHIVE_LIMIT` and `NativeSessionArchiveReceipt` for run retention's node archive request (ADR-039 Amendment 11).
- Native execution node declarations can carry `supportsHostRefresh`. `NativeNodeSessionEnvelope` types the gateway's `native.session` request to a node, including its `hostRelease` list.
- `SlotPrepareParams` documents that `runId` and `bindRunId` supply the run's `flowType`, `domain` and `app` when those are unset, and must name a run of the slot's project.
- `SlotRunHistoryEntry` gains an optional `domain`: the run's domain.
- `OWNED_WORKER_IDLE_WAIT_MS` (15 minutes) is how long the gateway waits for a busy owned worker before a package refresh. `RUN_REFRESH_PUBLISH_PACKAGE_TIMEOUT_MS` (20 minutes) is the client timeout for `run.refreshPublishPackage`.

## 0.92.1 - 2026-11-25

- Shared eval-run helpers for run lists: isEvalRun (comparison lane), evalRunBadge, productRunsFirst and productFamiliesFirst, and RunListQuery lane 'product' to hide eval runs. selectRecentRunFamilyGroups lists product families before eval-only ones. Command Center and Companion use them.
- `prepare.pinned_profiles` (`ProjectPrepareConfig.pinnedProfiles`) and `pinned_kind` (`PrepareProfileConfig.pinnedKind`, `PREPARE_PINNED_KINDS`) declare what a pinned comparison run prepares with. `Run.prepareArtifact` (`RunPrepareArtifact`) records the build on the slot for the run's `startRef`: installed and verified (`enforced: true`) or observed (`enforced: false`).
- `releaseAtLeast(version, minimum)` answers whether a peer's reported release is at least `minimum`, with an unreported or unparseable version answering false. A caller gating a new behavior on node support degrades instead of assuming the node is current.
- `PREPARE_REQUIREMENTS` gains `required_skills_present`, so a prepare profile can require that the files its pack's `required_skills` rules name exist in the checkout before it is selected.
- Run traces (ADR-039 Amendment 10): per-session archive refs (`runnerSessionArchives`, `sessionKey`, `answersRound`), the run fields `gradedOutput`, `finalHead`, `prHead`, `mergeSha`, `completionAcceptance` and `attemptLog`, `traces.enabled` in project config, and the `run.grade.external.record`, `run.interview.record` and `run.episode.recapture` method types.
- `NodeInfo.observationCapabilities` reports what a node declared at connect. `NODE_FS_READ_FILES_MAX_FILES` caps one `fs.readFiles` request at 64 files.
- `RunCiWatchState.holdReleasedAt` records when a replay that re-ran ci-watch handed a held PR back to automation. An operator hold is derived from `Run.decisions` (a `wait` at `inline_fix_blocked` while that gate offered a dispatch). A post-gate replay keeps those resolved decisions, so a hold resolved before this time no longer applies; a pr-complete replay drops them.
- `PRStatus.headSha` is the PR's head commit on GitHub, when the read returned it.
- `RunCiWatchState.holdClearedAt` records, per held gate, the last time a complete read showed its state clear; a "Keep holding" answered before it no longer quiets the gate.
- `PRStatus.readErrors` lists the component reads GitHub could not complete for that snapshot.
- Add `reviewEndsWithAcceptedFix` and `isAcceptedFixAttempt`. A review whose final attempt is a gateway-accepted worker fix no longer counts as passing in `qualifyingPassingReviews` or the gate review counts, and its freshness label reads "fix accepted without re-review".
- Document `watch.port` on PID-file resource watches: the port the watched process serves.
- `runLinkedTicketsView` reports each ticket's `title` and whether the run `named` it — through its fetched key, a recorded linked ticket or an operator addition — so a caller can render the recorded summary and tell a real ticket from a ref that merely matches the Jira key shape. A backlog run's `MANUAL-000124` matches that shape, and treating it as a ticket publishes a dead browse URL.
- `TaskProgressParams.summary` asks `task.progress` for `TaskProgressResult.summary` (done/total, current phase and step) instead of the full checklist. A summary read depends on `progress` and `run` only; a full read still follows `artifacts`, which acceptance and evidence views need.
- `LLMConfigGetResult.tierModels` and `LLMConfigSetParams.tierModels` (`LLMTierModels`, `LLMTierName`): per-provider tier model overrides. A set replaces every saved override; `{}` clears them.
- `LLM_TIER_NAMES` (`['fast', 'standard', 'smart']`): the tier names callers use instead of a model id, shared by the gateway and Command Center.
- `readLegacyStorageFacts` reports a Run bundle store whose volume is not mounted as `unavailable` with its bound root, instead of throwing `ENOENT` from `realpath`. The binding is validated first. A store that is present still has its pairing checked, a configured root unlike the bound one still fails, and a root that exists but cannot be read is an error, not an unmounted volume. `readLegacyStorageFacts` is exported from `@farmslot/protocol/node/farm-paths`.
- `NodeInfo.lastRefusedDuplicate` records the last connection refused because that node already held the machine.
- A static review's replay refusal names the run that holds its workspace (its successor, or the predecessor a never-launched continuation handed it back to), and the `transferredTo` contract documents the hand-back.
- `RunEngineState.staleReceiptSendBack` records the one automatic COMPLETE send-back a run gets for stale deterministic CI receipts, and `RunEngineState.openReviewFindings` keeps the findings a review verdict left open with a blocker or major across a replay. `review-approval-policy.cjs` exports `reviewSeverityCounts`, the per-severity count `reviewRecommendation` uses.
- `reviewPublicationPending(run)` is true for a finished review whose requested PR publication has neither a published receipt nor an error. While it is true, `runDisplayStatus` and `deriveRunLifecycleView` show the run as `Publishing review` instead of done.
- `TaskStepSubtaskProgress.ownerEnded` (display only): the unit is unsettled but the context owning its parent checklist has ended. The child's status is unchanged.
- `PrepareStepOutput` and `SlotPrepareResult` gain `tempScrub` (`TempScrubReceipt`: the files a new run's prepare cleared from `temp/`), `keptBranches` and `lockfilesRewritten`. The run evidence summary never counts `tempScrub` paths as artifacts.
- `NodeFsReadFilesParams`/`NodeFsReadFilesResult` describe the node `fs.readFiles` method, and `NodeObservationCapabilities.batchReads` declares it.
- Add `CompleteStepOutput.timing` (`CompleteStepTiming`: per-phase wall time, run-bundle lock wait and hold, processes by kind) and `Run.slotRelease` (the run's latest slot release that freed its slot, with its duration).
- `CompleteStepTiming.bundleLock` gains optional `holds` (wait and hold by kind of holder) and `opsMs` (self time of each store operation the step ran, non-overlapping).
- `Run.slotRelease` gains optional `phasesMs` and `bundleLock`: where a finished-run release spent its time.

## 0.92.0 - 2026-11-21

- Allow Command Center review links to share the recording, recipe attempt, and timeline page.
- Include an optional accounting revision on run detail reads and mark journal-verified usage lease coverage.
- The run evidence response can carry transient invocation flow for the current recipe attempt while recorded evidence is pending.
- Worker terminal subscribe responses and exit events identify the adopted subscription so clients can ignore exits from superseded subscriptions.
- Preserve the provider-reported subtotal and pricing scope on remote tmux Pi receipts. Expose the known subtotal when usage is recovered from a retained transcript.

## 0.91.0 - 2026-11-19

- Add optional qualified invocation timing to recipe flow updates, preserving unknown measurements.
- `RunMonitorState` gains `gateWaitMs`: time the monitor itself spent blocked on a decision card, excluded from the execution timeout and kept separate from `operatorWaitMs`, which is recomputed each poll from the worker's own `waitingForOperator` signal and so cannot carry a wait the gateway owns.
- `RunMonitorState` also gains `gateWaitStartedAt`: when the monitor started waiting on the card it is on now, so a restart mid-card can credit the slice the previous process never finished.
- `RunMonitorState` also gains `gateWaitDecisionId`: the decision `gateWaitStartedAt` belongs to, so that only whatever answers that decision clears its marker. More than one monitor can be alive for a run, and the marker alone cannot say whose wait it is.
- `CLAUDE_CLI_EFFORTS` is the Claude CLI effort list: low, medium, high, xhigh, and max.

## 0.90.0 - 2026-11-18

- Codex defaults to `gpt-6.2-sol`, including backlog and roadmap refinement. `gpt-6.2-sol` and `gpt-6.2-astra` are known models with the full reasoning set, and `gpt-6.1-sol` stays selectable.
- Add optional active-invocation ancestry to recipe flow updates, with parent, root-based depth and labeled breadcrumbs while accepting older updates.
- `parseReviewRuleDeclaration` is exported, and a project may declare its review rule pack on `static_review.rule_pack` (ADR-0073 Amendment 1). `FrozenReviewRulePack` names a declared pack frozen with its digest.
- Keep the review round-limit rejection code in slim run rows when the rejection body is too large.

## 0.89.0 - 2026-11-18

- Add the retained-artifact text-search RPC contract and shareable content-search preview fields.
- Share the prepared composed-recipe invocation tree and overall action progress, preserving repeated calls, branch uncertainty and teardown without counting containers twice.
- Add the review rule pack contracts (ADR-0073 Amendment 1): `parseReviewRulePack`, `parseReviewRuleSelection` (bound to the frozen pack digest and declared client, covering the families that client's review carries) and `parseReviewRuleProposal`. A `required_skills` skill may declare `review: { pack, client, level }`, and the frozen skill carries the pack's digest.
- Preserve the reviewer conversation across reliable rebases using a pinned author interdiff; record bounded, qualified cold fallbacks without upstream-only review noise.

## 0.88.0 - 2026-11-18

- `SessionToolUsage` and its segments carry `compactions` (null with a reason when the runner records none) and per-step `costUsd`; `task.progress` returns `liveSpend`, the viewed session's tokens, cost, compactions and tool calls so far, per checklist step.
- `Run.preWorkBaseSha` records the slot HEAD a run was first dispatched from, written once and never rewritten, so recorded before evidence has a base no later prepare can move.
- Share the dev host filter used by the Command Center dev server and the gateway page-origin allowlist.
- Expose optional host evidence distinguishing a fresh empty native thread from submitted or unknown input.
- Expose the explicit person review-policy override for checked current-package reviews while preserving hard prerequisites and evidence consent.
- An omitted PI effort defaults to high for every role. An explicit level, including xhigh, stays as selected.
- Keep equal cached read and collection data by identity so background checks do not redraw unchanged views; retain persistence and freshness checks.
- Expose the native host's confirmed worker launch digest so retained reviewers can safely reconcile compatibility upgrades after a lost reply.
- Add an explicit force option for health checks on slots owned by a run.
- Add the typed task-directory path and file-format reference contract, with one canonical artifacts/task-actions root and library-grouped missing-input gaps.
- Define documented task paths and purposes, and share an exact path check for skills Markdown and harness HTML without directory-wide allowances.

## 0.87.0 - 2026-11-16

- Run create accepts an optional task note. The generated TASK.md appends it as one Note section.
- Eval trial start accepts a domain. A blank domain matches the default. A named domain starts its own trial.
- Eval trial start accepts an optional worker transport and native profile. The default stays tmux.
- Eval trial start accepts a prepare profile. A blank profile matches the default. A named profile starts its own trial.
- `START_REFUSED_WORKER_SIGNAL_STATUS` names the one finished status a worker`s `mark start`refuses to re-open, so the gateway and the mark engine cannot drift apart about which signal a re-dispatch must clear. It is narrower than`isTerminalWorkerSignalStatus`on purpose:`blocked` is terminal for the run but resumable for the worker.
- Run detail (`run.get`) no longer rereads on every farm-wide run change: it depends on its own run key, which the gateway advances when a run whose facts it serves changes.

## 0.86.1 - 2026-11-15

- `WorkerTerminalContractDocument` carries `proofArtifacts`, the evidence each declaring checklist step claims, and `unattendedCompletion`, the gateway's statement that no person answers a refusal on this run.
- Session usage receipts carry `toolUsage`: tool calls in total and by name, the count before the first checklist mark, and tool calls, tokens and wall time for each stretch between checklist marks. Run metrics add `sessionToolCalls` and `sessionToolCallsBeforeFirstMark`.
- Run new before-fix eval trials on normal slots at the frozen base, with prior ignored inputs parked and candidate/first-output provenance preserved. Existing capsule trials retain their lifecycle.
- `WorkerSignalChecklistEvent` declares the fields the mark engine already writes — `skipped`, `reason` and `remarkedAt`, plus `outOfOrder` on the timing — and adds `note` for what a worker observed doing a step. Shapes are unchanged; those four shipped as undeclared JSON.

## 0.86.0 - 2026-11-15

- Define read-only detailed benchmark comparisons and preserve patch provenance and acceptance evidence separately from judge claims.
- Expose the existing native-result validators through a focused import path so native hosts avoid unrelated recipe startup work.
- PR rule scan subjects may leave out `matched` and `admitted` (absent means false), as they may their action lists; the gateway stores scanned PRs that matched nothing as their revision only.

## 0.85.0 - 2026-11-15

- Define read-only benchmark summaries and preserve score, cost and original-usage provenance when aggregating trials.
- The run list says "default" when no reasoning effort is stored. A stored level is shown as stored, so "off" stays "off" and "none" stays "none". A blank effort in the runner and model parts also reads "default".
- Allow blind trials to freeze an experiment-local candidate template without changing live template selection.
- Show the worker's recorded reasoning request as default, off or its effective level, preserving labels on older runs.

## 0.84.0 - 2026-11-14

- Retain the original repository identity in blind isolation provenance so parking does not trust worker-editable Git metadata.
- Add the gateway `state.configBackups` path, `<home>/state/config-backups` in both layouts.
- Filter the pool directory listing once per listing in `readPoolFiles`, not on every call; a backup-heavy pool directory made that filter most of each call.
- BREAKING CHANGE: `RunUpdatedPayload.run` is now a `RunUpdateNotice`: the run's `id`, `project`, `status`, `slotId` and `updatedAt`, no longer the whole `Run`. Read the rest of the run with `run.get`.
- Add optional same-session context compaction capability and durable continuation receipts.

## 0.83.2 - 2026-11-13

- Carry multiline checklist step detail in progress and shared display state.
- Add `clip.push` and `clip.list` with the farm `clipboard` resource key, so clients can show the last 20 clips agents sent the farm.
- Expose implementation, review, and family dollar costs with explicit unpriced reasons in gate summaries.
- Add `textLinkParts`, which splits message text into plain runs and http(s) links, and `nativeMessageCopyLabel` for message copy actions.
- Park local commits and dirty work before slot resets, with scoped list/restore and a bounded fleet summary.
- Show localsparks models in node model pickers.
- Carry recorded duration and canonical session cost into review-chain summaries, including archived generations.
- Retain optional worker launch placement for historical review display.
- Record the separate contained-browser CDP endpoint for blind trials.
- Re-arm automatic storage recovery only when the previously failed query or collection write succeeds, so later transient failures recover without looping on partially unavailable storage.
- Honor trial-level `review:false` across retries and resumes, reject contradictory reviewer overrides, and reject unknown `eval.trial.start` parameters.
- Retain eval trial reviewer overrides, reject conflicting retries, and finalize disabled judge reviews as unjudged without counting success or failure.
- Add an explicit fresh-chain choice for new PR review requests while preserving existing continuation behavior.
- Add TCP pressure samples and a shared macOS/Linux collector for node and local gateway metrics.
- Share CLI bin directories between deployment refresh and path migration so installed entrypoints keep working.
- Distinguish per-run session usage deltas from whole-session receipts and retain their task lease identities.
- Recover persistent caches after I/O failures, reverify retained runs with the gateway, and expose sync status for observed views.
- Label result acceptance as "Accept and close without publishing" so its terminal effect is explicit.
- Record exclusive reviewer workspace transfers and explicit delta-review fallback when session continuation is unsupported.
- The client cache applies the stale-fleet rule (`staleFleet`) to the entity-sync fleet when the versions reply says the snapshot is stale. `FLEET_STALE_MS_DEFAULT` exports the gateway's default threshold, now 10 minutes, so scripts and tests read one value.
- Allow dispatch replay to continue a retained static reviewer while preserving workspace identity and refusing reviewer replacement.
- Show pending review publication as Waiting for posting decision across shared run views.
- Preserve literal replacement text in template helpers and checklist renumbering.
- Entity sync (ADR-071 Amendment 4): `fleet.status` and `pr.list` gain the `{ versions: true }` and `{ ids }` read shapes, `resource.changed` entries carry `changedEntity` and `membershipRevision`, and the gateway advertises `resourceChanges.entitySync`. The shared client cache holds slots, machines and PRs as entities, applies pushed ones without a read, verifies each collection after a reconnect and keeps the rows offline.
- `ResourceSyncState` gains `catch-up` with `done` and `total`.
- `computeSummary` and `reattachHostLoad` are exported for clients.
- `HelloPayload` is empty: `hello` no longer carries the fleet.
- `currentFarmPaths` reads the instance marker at most once a second per home instead of on every call; `forgetFarmInstanceMarkers` makes the next resolution read it again after this process writes one.
- Cache parsed pool files and re-read only a file whose stat changed, so slot lookups and node-link policy checks stop re-reading every pool on each call. A file changed less than two seconds before it was read is read again until it settles, since coarse filesystem timestamps can hide a quick second write.
- Add `deepFreeze` and `isRacyStamp` for stat-stamp caches.
- Cache resolved farm paths by the environment variables they read and the instance marker's file stamp, instead of scanning the whole environment on every call.
- Add `fs.readText` and `fs.isFile` node file reads (`NodeFsReadTextParams`, `NODE_FS_READ_TEXT_MAX_BYTES`) and the `textReads` node observation capability.
- Report gateway HTTP request counts, status classes and duration alongside managed work in performance diagnostics.
- Keep unchanged native conversation entries and rows as the same objects across streamed updates, so clients re-render only what changed.
- Export `validatePackEntries`, the portability policy over a pack's owned entries, so a caller that lists the entries can check them without a second scan.
- Check a project pack's portability without blocking the gateway on file reads: the asynchronous scan reads paths, links and file contents and removes its temporary repository with `fs/promises`.
- Add `validatePackPortabilityAsync` and `listPackOwnedEntriesAsync`, which run the pack ownership scan's Git calls through a caller-supplied runner; the synchronous functions are unchanged.
- Remove the `prRules.updated` event name: the gateway no longer sends it. Read the rules with `prRules.list` when the `pr-automation` resource changes.
- Add `RunListRow`, the honest type of a `run.list` row, and `runListRow(run)`, the row the gateway serves: the run without its heavy keys. It drops `resourcePosture`, `sessionUsage`, `visualJudgmentReceipts` and `templateProvenance`, leaves the output file manifest out as `trimRunForList` does, and keeps the step outputs list surfaces read (through `listStepOutputs`, each such key in the bounded shape its view reads, CI check names and fix labels capped). Any other step-output value of at most `RUN_LIST_STEP_OUTPUT_VALUE_LIMIT` (512 B) is served as stored; a larger one keeps only its videos, before/after visuals and diff files, each where the step held it, an entry as its path, purpose and size. On every stored run measured, a client build older than the served summary keeps its evidence chips, Diff file and diff stat and never counts more than it did; ADR-071 Amendment 3 lists the known differences for such a build. Decisions are the ones `trimRunForList` serves, without their selection, attestation and the heavy keys of their payload; engine state, agent contexts, metrics, the ticket, the review result and the review subject leave out only their heavy keys. Every small field stays. A row says what it left out: `payloadTrimmed` names payload keys, `outputsTrimmed: true` marks a step, `detailTrimmed: true` marks a row that left out any other heavy key, and `runHasTrimmedDetail` reads all of them. Row versions are still `sha256(trimRunForList(run))`.
- `RunEvidenceSummary` also carries `diffStat`, `diffArtifactPath` (the file `diffArtifactCandidate`, now shared from protocol, picks for a run's Diff action) and `catalogCounts`, the eval catalog's counts of a run's step-output artifacts (`runCatalogCounts`), kept apart from the list chips' counts. `summarizeRunEvidence` always computes from what it is given; `runListEvidenceSummary(row)` returns a row's served summary, or computes one from a row cached before slim rows.
- The client cache never derives a run detail version by hashing a slim row: until the version list is held, a slim row does not mark its stored detail as changed, so a cold start no longer rereads `run.get` for every listed run. Full rows from an older gateway keep the derived version.

## 0.83.1 - 2026-11-09

- Match raw ticket criteria to task-init definitions without changing stored criteria or derived proof identity.

- Keep farm path resolution silent for supported legacy environment overrides so JSON consumers can parse output; override names remain available in `farmslot paths --json`.
- Retain full review-launch inputs alongside attempt-bound fix inputs so recovery detects description and worker report edits.

## 0.83.0 - 2026-11-09

- `project.json` `recipe.viewer` accepts `link` (false turns off the run-end view command) and `template` (a project page template module) for the local run evidence viewer.

- Resolve and report instance paths, including validated remote deployment markers and legacy machine overrides.
- `TaskOperation.processStartedAt` is optional: a sandboxed owner that cannot run `ps` records no start time.
- `LinkedTicket.fromPrBody` marks a ticket fetched only because the PR body links it, so a later fetch derives it again from the current body instead of keeping it.
- Share Codex effort resolution across terminal and native callers, preserving automatic defaults and refusing unsupported model levels.

## 0.82.3 - 2026-11-09

- `RunAdoptPublishedPrParams` is a union of a content-match request (`runId`, `prRef`, optional `reason`) and the attested request. New optional `HumanPublicationAdoptionReceipt.match` and `RunDecision.publicationAdoption` record how an adopted PR was matched.
- `ProjectScriptedCommandConfig` gains `runtime?: 'self-managed'` and the `isScriptedCommandRuntime` guard: a project command that starts and stops its own runtime.
- `Run.archivedPriorRunIds` and `QueueItem.archivedPriorRunIds`: the failed runs of a multi-PR backlog item that its enqueue archived before its next run.
- New `isArtifactOnlyScriptedCommandRun` and `WorkerTerminalContractDocument.scriptedCommand` for scripted command runs judged by their command result.
- `findSlotByRepo` treats a slot repo the caller may not read (EPERM/EACCES) as a non-match instead of failing the lookup.

## 0.82.2 - 2026-11-08

- Add `completionPolicy`, `pipelineReview` and `skipPrepare` to backlog items and their create/update inputs, `pipelineReview` to dispatch queue items, and the `isRunCompletionPolicy` / `isRunPipelineReviewPolicy` guards.
- Add the required skill set contract (ADR-049 Amendment 3): `RequiredSkillsConfig`, `RequiredSkillSet`, `parseRequiredSkillsConfig` and `isRequiredSkillSet`.
- Report blind trial Git isolation in slot repo checks.
- Add advertised task runtime support and an authorized node-link task operation so initialization and retained verification can run in node threads with their existing execution identity and lease fences.

## 0.82.1 - 2026-11-08

- Add frozen proof-only eval inputs and proof-output identity alongside existing implementation trials.
- Retry persistent caching on reconnect after temporary store failures, retaining readable data and clearing the storage notice after recovery.

## 0.82.0 - 2026-11-08

- Share versioned recipe-shape policy, static AC coverage and concrete feedback across runtime and offline consumers.

## 0.81.0 - 2026-11-07

- Define capability-gated persistent node commands, durable outcomes and bounded resumable streams without changing peer compatibility rules.

## 0.80.0 - 2026-11-07

- Share native tool diffs and text-diff formatting between clients, with optional registered-agent effort choices.

## 0.79.0 - 2026-11-07

- Define bounded live conversation subscriptions and share their cache, replay, ownership fences and paint measurements across clients.
- Declare peer versions and oldest supported peers; accept mutually supported protocol/runtime releases without exact-version equality.

## 0.78.0 - 2026-11-06

- Choose standalone native tool approvals separately from planning, preserve launch choices in shared links, and identify non-Git Changes views.
- Charge review rounds only for recorded verdicts, keeping pending reservations and no-verdict outcomes distinct.

## 0.77.0 - 2026-11-06

- Add a family usage projection for shared session receipts, accounting contributions and review-round timing.
- Measure shared RPC and offline cache performance, with authenticated diagnostics and action budgets.
- Share context-configured display state across clients and expose bounded resident content previews for cached first paint.
- Preserve structured missing-file errors through display reads.
- Restore the Review History choice from shared links and retain it across native tab navigation.
- Give current run reads a bounded two-minute window for publication-source and retained-evidence verification, so a slow read can refresh a ready gate.
- Add shared pipeline session usage receipts with runner, model, effort, role, flow, identity, token splits, pricing status and duration, retained across relaunches and replays.
- `run.extendReviewBudget` takes an optional `slotId`: the slot a failed run whose slot was released re-binds at the approved head.
- Clarify that farm-wide worker discovery skips disconnected machines and pools with no enabled slots.
- Retain watched check failure conclusions and CI fix scope refusals for operator decisions.
- Allow the four scripted recovery behaviours in scenario configuration.
- Declare bounded shared runtime claims and project recording capability metadata.
- Record when a pending ticket refresh is superseded so its history survives a fresh admission.
- Add opt-in ticket scope refresh and its person action history to publication package refresh.
- Retain slotless review workspaces and exact reviewer conversations for a configurable project window, default seven days, so re-reviews resume the prior session on only the new diff. Expired storage is reclaimed safely and expiry is reported before a cold review.
- Runs record `requestedSlotId`, the slot a caller or operator explicitly asked for, separately from the slot the engine placed them on.
- Share bounded reconnect backoff, liveness probes and lifecycle/network recovery across Command Center and Companion.
- Resume interrupted recovery without an identity from the client. Keep live owners and local work protected, and park unpublished commits retained by a terminal owner.
- Open held review source without rereading it and batch missing source reads during prefetch.

## 0.76.0 - 2026-11-04

- Define admin-person standalone session requester attribution, execution-target availability and real home metadata.
- Start native conversations from a prompt, a filtered workspace or custom directory on a catalogued machine, and shared harness/model/effort controls.
- Add machine-scoped creation of isolated terminal sessions.
- Preserve run artifact browser filters and file selection in shared desktop view links.
- Run records expose decisionHistoryCount for retired decision rows stored separately from routine run reads and events.
- Preserve expanded review-round selections in shared run links across Command Center and Companion.
- Serialize cache admission and eviction across browser tabs sharing a durable store so their combined data stays within the configured budgets.

## 0.75.0 - 2026-11-03

- `SlotReleaseParams.skipArtifacts` is removed: a slot release no longer copies artifacts, so there is nothing to skip (F313).
- `SlotStatus.retained` (`{ items, bytes }`): the nested checkouts that slot releases moved aside on the slot host instead of deleting them, and their total size there (F310).
- `ReadyGatePayload.mergeConflicts`/`behindMain` are probed against the publication base (a stacked run's upstream branch), and a conflict on a publication gate now blocks its advancing actions (doc only; no shape change).
- A client-cache observer that throws no longer stops the other observers or the cache's reads; each failing observer is logged once with `console.error`. Before, an observer that threw as a read started, or on its first delivery from `observe`, left that query loading with no request sent until the next reconnect.
- `DispatchPreview.inheritedAcceptance`: the parent run and its original criteria a pr-complete run is held to, or `unavailable` with the reason.
- `Run.parkedCommits` (`ParkedRunCommits[]`): an artifact-only run's own branch commits, parked under `refs/farmslot/parked/<run>/<head>` when its slot returned to idle (append-only).
- `Run.releasedCheckout`: the branch and head an artifact-only run left on its slot when COMPLETE released the slot's ownership; a later ownerless return to idle parks only that head.
- `RunEngineState.publishGate.refusedEvidencePackageId`: the prepared package a human-gate replay found the worker's evidence refused against; while it is still `packageId`, the gate rebuilds rather than reuses it.
- `RunPipelineReviewPolicy` (`'default' | 'none'`) on `Run`, `RunCreateParams` and `DispatchPreviewParams` (with `completionPolicy`), `DispatchPreview.pipelineReview`, and the shared `pipelineReviewOffReason` / `pipelineReviewPolicyError` rule. Only an artifact-only dev or fix-bug run may turn its pipeline review off, and not alongside `reviewSequence`, `reviewPolicy` or an eval experiment; an unknown value is refused.
- `compareText` orders strings as `localeCompare` does, through one shared `Intl.Collator`. Run lists and family groups sort with it.
- Content prefetch hashes files and artifacts in 16 KB slices, one per macrotask, so a large file no longer blocks a frame; content a person opens still verifies at once.
- Change notifications match queries by dependency ids computed when the query is first observed.
- `ContentPrefetchOptions.media` (`ContentPrefetchMedia`, `ContentPrefetchMediaEntry`): a pending gate's videos and images over the content row cap go to a client media holder by digest, with the gate's age, instead of loading only when opened. `base64Bytes` and `createSha256` (chunked SHA-256) are exported from the client cache.
- A gate or run whose first `run.get` fails (a timeout on a busy gateway, not a refusal), or a gate whose package does not fully load, is prefetched again after 5 s, 30 s, then every 2 minutes until a read succeeds or the run leaves the targets. Before, nothing read it again until the gateway connection changed, so a pending gate's evidence, videos included, never reached the device. A gate whose review diff cannot be read still hands its videos and large images to the media holder.
- `awaitsHumanDecision(run)` is exported: a run at its human gate (also while a review it requested is still running and its ready decision is already resolved) or blocked at an open one, the runs the review queues show as waiting on a decision. Prefetch treats such a run as a gate and keeps prefetching its current package after its ready decision is resolved.
- `CommandMethod` is now the closed `GATEWAY_COMMAND_METHODS` list, and `GATEWAY_READ_EXCEPTIONS` names the only reads a client sends outside the shared cache (ADR-071 Amendment 2: offline-first reads).
- New `AppBindingMismatchPayload` (`kind: 'app_binding_mismatch'`) in `RunDecisionPayload`: the slot, the run's app, the slot's app and its source, and the project's slots bound to the run's app when they could be listed, and `operatorPick` when the slot came from a slot picker (F306).
- New `projectDefaultApp(project)`: `recipe.app`, else the project's only declared app.
- `PoolConfig` slots may carry `app`.
- Record the question-tool setting of native worker processes and terminal worker contexts so retained task handoffs can resume or relaunch when it changes.
- `trimRunForList`, `trimDecisionForList` and `RUN_LIST_PAYLOAD_VALUE_LIMIT` move here from the gateway (`runs/list-trim`), beside the new `runHasTrimmedDetail(run)`, moved from Command Center: whether a run.list row left out its output manifest or any decision payload value, which a view shows as not loaded until `run.get` lands. One module now holds what run.list leaves out and how a client tells.
- `readRefused(error)` (client-cache): whether a read error is a gateway refusal (`RUN_NOT_FOUND`, `NOT_FOUND`, `RESOURCE_NOT_FOUND`, `AUTH_REQUIRED`, `AUTH_FORBIDDEN`), the same codes on which the cache evicts saved data. A network failure or timeout is not one.
- `currentReviewChainEntry` reports `unresolvedCount: null` when the review result's `lineComments` is missing, as on a run.list row that trimmed it, instead of throwing.
- `slotRecoveryEligibility` treats a clean ownerless checkout with unpushed commits as safe for bulk release with no confirmation, because the release parks those commits. New `parksSlotCommits`, `SlotParkedCommits` and `slotParkedDetail`. `SlotRefreshResult` and `FleetRefreshSlotUpdateEvent` gain an optional `parked` report.
- `FleetStatus.poolErrors` lists pool files the last fleet refresh could not parse, and `SlotStatus.configError` gives why a slot's config could not be loaded.
- Recording timelines accept equal adjacent presentation timestamps without dropping decoded frames; backwards, invalid and out-of-duration timestamps remain invalid.
- Template previews and options on Dispatch accept an execution template id of the form `<flow>/<name>` (for example `pr-complete/default`). Before, every preview failed with "Invalid configuration selector: executionTemplateId". Command Center checks the selector before sending, and the gateway checks it again on marked reads, so both must run this version. The id still refuses `\`, empty segments, and `.` or `..` segments, and other configuration selectors stay single segments (F319).
- `isPickerCatalogModel` and `runnerModelProviderLabel` hold the one rule for which node catalog models a picker shows: LiteLLM ("Consensys LiteLLM"), xAI, Anthropic and local omlx/lmstudio models, without Claude 4.x or older or Grok before 4.7. `RunnerCatalogModel.nodes` names the execution nodes that list a model when some node does not. Pi and OpenCode have no `RUNNER_PICKER_MODELS` seed any more, `PI_ANTHROPIC_MODELS` is removed, and `DEFAULT_PI_MODEL` and `DEFAULT_GROK_MODEL` are `grok-4.7`. `NativeRunnerOption.nodeModels` holds each execution node's models for Pi and OpenCode, and `nativeRunnerModels(option, executionNodeId)` picks the list for a session's node. `DispatchCandidatesParams` takes the chosen `runner` and `model`.
- Keep bounded Dispatch candidate and ticket-match snapshots in the shared client store, with candidate invalidation when fleet, run, configuration or model catalogs change.

## 0.74.10 - 2026-11-01

- `runWorkerEffort` names a run's worker effort (the worker context, then its native session, the dispatch effort, then the execution-profile choice for its runner and model), and `runEngineLabel` formats `runner/model · effort` with the effort only when known.
- `nativeImplementableKey` picks the proposed plan a client can offer Implement on (the latest turn of an idle, standalone plan-mode session ended with it, nothing pending); `nativeImplementSession` gives the new default-mode session's create parameters (the planning session's node, runner, model, effort, profile and directory) and `nativeImplementPrompt` its first message (ADR-057 Amendment 9).
- `markdownFence(content, info?)` fences text as a Markdown code block that it cannot close early, and `nativeTailLines(lines, max)` keeps the last lines after a "… N earlier lines" line; the command card, recipe-cli artifacts, publication receipts and Command Center's terminal context share them.
- `GatewayAuthConnectResult.capabilities.terminalInputSequence.durable` says panes keep the typed-input record across gateway restarts; otherwise `instance` names the process that has it. `NodeInfo.terminalInputSequence` marks a node whose `tmux.send` takes `seq`. The pane record helpers (`terminalInputRecordOption`, `parseTerminalInputRecord`, `staleTerminalInputRecords`, `isTerminalInputStream`) define the `@farmslot-input-<stream>` tmux pane option both write.

## 0.74.9 - 2026-11-01

- `turn.changes` (`NativeTurnChanges`, `NativeTurnFile`) lists the files a native turn changed in its Git working tree, with line counts, between the host's checkpoints before and after it (`from`, `to`), or why they are `unavailable`. `native.session.turn.diff` (`NativeSessionTurnDiffParams`, `NativeSessionTurnDiffResult`) returns one listed file's diff between those checkpoints. The client-cache timeline has a `changes` entry (none for a turn that changed nothing) with `nativeTurnChangesText` ("Changed 3 files · +12 −4"), and the history projection is bumped so cached histories are read again once (ADR-057 Amendment 9).
- `TerminalInputSequence` and an optional `seq` on `TerminalInputParams` and `TerminalWorkerInputParams`; `GatewayAuthConnectResult.capabilities.terminalInputSequence` (`{ instance }`) names the gateway process that writes each number once.

## 0.74.8 - 2026-11-01

- `NativeSessionSendParams.delivery: 'steer'` adds a message to the running turn when the session reports `NativeSessionCapabilities.steer`; its receipt carries `steered: true` and settles with that turn. `nativeSteerAvailable` says when to offer Steer (the capability and a running turn), and `nativeDeliveryLabel` reads a steered, accepted message as "Added to the running turn". `nativeCommandLockSettled` also releases a client's held message once the runner accepted it and the conversation shows it, instead of only when its turn ends.

## 0.74.7 - 2026-11-01

- `plan.updated` (`NativeSessionPlan`, `NativePlanStep`) carries a runner's whole plan: a `checklist` of steps (`pending`, `in-progress`, `completed`, with an optional note) or a `proposal` in markdown. The client-cache timeline has a `plan` entry, one per turn and kind, updated in place under the key of its first update; `nativePlanText` gives a checklist's progress ("3 of 5 steps"); `nativeTimelineRows` marks a plan whose turn ended (`ended`), `nativeWatchTools` also watches running plans, and `nativePlanOpen` keeps a watched plan open. A long proposal collapses like a long message. The history projection is bumped, so cached histories that dropped plans are read again once.
- `RunAttestBeforeAttemptParams.recipeRunId` documents the attempt path under `artifacts/recipe-runs/`, including the harness's `attempts/<id>` layout.

## 0.74.6 - 2026-11-01

- `native.session.cancel` removes a native message still queued for the next turn: it takes a session target and `commandId` and returns the receipt, failed and never submitted, with outcome `cancelled`. `NativeSessionCapabilities.cancelQueued` says the session's host supports it, and `nativeMessageCancelable` says whether a client can take a sent message back (ADR-057 Amendment 9).
- `run.attestBeforeAttempt` (`RunAttestBeforeAttemptParams`, `RunAttestBeforeAttemptResult`), `BeforeAttemptAttestation`, `Run.beforeAttemptAttestations` and `ReadyGatePrPackage.beforeAttemptAttestationIds` record a person's attestation of a same-run recipe attempt as before-only evidence. `buildRunDecisionActionRequest` routes the `attest-before-attempt` gate action (`ATTEST_BEFORE_ATTEMPT_ACTION`) to it with the displayed package hash (ADR-062 Amendment 21).
- `ProjectConfig.slotSelection` (`ProjectSlotSelectionConfig`, `PhysicalDeviceSlotPolicy`) carries project.json `slot_selection.physical_devices`. `RunCreateParams.requiredCapabilities` names capability ids the run's slot must provide; `RunSlotCapabilityRequirements.sourceSlotId` is optional, unset for create-time requirements.
- `nativeMessageShown` says whether a native conversation shows a sent message yet (its submission or acceptance, with the text), the rule `nativeTimeline` uses for user entries, so a client can show a message it sent until then. `nativeMessageDropped` says from its receipt that the host failed a sent message without submitting it (a queued message when the session closes or its worker lease changes), so a client can give the text back.

## 0.74.5 - 2026-10-31

- `nativeSendLabel` gives a native composer's send action for a session state: "Send" when idle, "Queue message" for the next turn while a turn runs or waits on a request, none when the session takes no input. `nativeHistoryCanSend` is the held-data rule for sending a message: current, complete history of the conversation on screen (same generation, worker lease and task scope, not released), without `nativeHistoryCanAct`'s requirement that it be the exact snapshot on screen, so a newer read landing while a turn streams does not refuse a queued message.
- `RunEngineState.taskInit` records whether a run's task still waits for node initialization after prepare (`pending`) or is `initialized`.
- `NativeSessionEvent.tool` is `NativeSessionTool`, with optional `kind` (`NativeToolKind`: `command`, `file-edit`, `file-read`, `search`, `web`, `other`), `command` and `paths` set by the runner adapter. `nativeToolLabel` reads a tool call as "Run npm test", "Change a.ts, b.ts", "Read a.ts" or "Search src", or the runner's name; native timeline entries and `nativeWorkLabel` use it. `nativeCommandText` gives a command card's text: the command's first line and its last 10 output lines, cleaned as the terminal screen cleans them. `stripTerminalControls`, `terminalLinesFromText` and `terminalTailLinesFromText` move into the client cache from Companion; `stripTerminalControls` ends an OSC sequence at its own terminator, so a terminal hyperlink (OSC 8) keeps its text.
- `NativeSessionEvent.response`, optional, on `approval.resolved`: the response the host delivered for the request (`decision` or `answers`); absent when the host did not deliver one. `nativeTimeline` keeps each resolved request as a `resolution` entry, "Approved: …", "Declined: …", "Answered: question → answer" or "Resolved: …". Cached native history keeps them, and a snapshot saved by an older reader is read again from its start, once.
- `FamilyObservabilitySnapshot.latestRunId` is optional: a reference-only eval family has no runs yet.
- `nativeTimelineRows` adds a summary row for each finished turn's tool calls ("Worked for 4m 12s · 6 tools", "Stopped after …", "Failed after …") just before the turn's end, and marks those tools with it; tools keep their keys, and messages, statuses and a running turn stay as they are. A turn also ends where its host stopped (`session.closed`). `nativeWatchTools` and `nativeFoldWatched` decide that a turn seen running in a live read starts open.
- `nativeWork` finds the turn a native session is running, when it started and its current tool; `nativeWorkLabel` gives "Working · 1m 12s · Bash". Cached native history keeps the running turn's `turn.started`, which it dropped before as not a timeline entry.
- `nativeMessagePreview` gives the first 8 lines (at most 600 characters) of a native conversation message over 12 lines or 900 characters, with its line count; `nativeEntryPreview` applies it to user messages only, and `nativeMessageToggleLabel` gives the "Show all · N lines" or "Show less" label.
- `NativeFollow`, `NATIVE_FOLLOW_LATEST`, `nativeFollowScrolled`, `nativeFollowGrew` and `nativeFollowLabel` track whether a native conversation reader follows new output and how many entries arrived while they read further up.

## 0.74.4 - 2026-10-30

- `buildGatewayPairingLink` turns a pairing QR payload into a Companion pair link (`farmslot://pair?payload=…`, or `farmslot-preview://` and `farmslot-development://` for those builds), encoded so it passes through `adb shell am start -d` unchanged.
- `NativeTranscript`, `appendNativePage`, `nativeDeliveryLabel` and `nativeCommandLockSettled` move into the client cache, replacing the copies Command Center and Companion each kept.
- `isSupersededRead`, `heldDataIsSaved` and `canActOn` move from Command Center into the client cache. `nativeHistoryCanAct` takes the full query state and follows `canActOn` for history read on this connection: a change notice or a reply that trails a newer write no longer locks native input. History restored from storage, offline history, a failed read and reads superseded for 60 s still wait for a current read.
- Record blind eval provenance and comparison eligibility without rewriting historical result packages.

## 0.74.3 - 2026-10-30

- Keep loaded native history while a healthy source change refreshes the read; report real observation failures separately.
- The resource cache ignores a change to a known resource key that no held query declares, such as another slot or workspace. Only a family this client does not know still rereads everything held. Before this, a busy farm reread every query several times a second.
- An automatic reread called for only by farm-wide slot key changes waits at least 10 s after the last read (`fleet.status`, and `copilot.status`, `pr.forSlot` when only slots changed); a busy farm changes those keys several times a second. A change to any other declared key is read at its own cadence. `pr.list` waits 30 s after run, slot and worker changes, which only place PRs on slots; a GitHub change is still read at once. `run.list` waits 30 s after run changes, which the gateway publishes at every run write. A `decision.list` query reads each decision change at once unless its consumer sets the same floor (Command Center does, since it rereads the inbox on decision events and before an answer). `GatewayResourceCache.retryAfterPending` reads after a read already in flight instead of joining it, for a caller that learned of a change that read may predate. After a failed read, the next automatic reread waits as long as the failed read took, doubling with each failure up to 5 min, so a gateway too slow to answer is not sent the same read every timeout. A user retry is not delayed. The offline prefetch checks an active run's slot head only while a view reads that slot's workspace (`GatewayResourceCache.observedKey`), at most once a minute, and drops a check queued while the view was open once it closes. A diff read that failed is tried again at the next check.
- A run list view served from the shared run collection reports the collection's observation time, so a live view and a cold start's view of the same collection carry the same `observedAt`.

## 0.74.2 - 2026-10-29

- Retain counted message identities when restoring incremental worker usage.

## 0.74.1 - 2026-10-29

- Add run list version lists (Version lists rules 1-6). `run.list` takes `versions` and `ids` and returns `versions`, with `RunListVersion`. On gateways with `capabilities.resourceChanges.versionLists`, the cache answers every run.list view from one shared collection: a runs change is one versions read, and only changed and missing ids are read, in pages. Rows are stored with `ResourceStore.getRows` and `mergeRows`, full bodies active runs first, then newest, up to the run list's bound. `runListPage`, `matchesRunList`, `sortRunList`, `runListLimit` and `RunListProjection` share the gateway's filters, a `limit` of `RUN_LIST_UNLIMITED` lists every matching run, `selectRunList` accepts projections, and `GatewayResourceCache.runListProjections` lists every live run's projection.
- Add conditional file edits (ADR-009 Amendment 1). `fs.read` returns `hash`, the SHA-256 of the raw bytes, on hosts that support them. `fs.write`, `fs.rename` and `fs.delete` take `expectedHash` and `runId`, and a failed precondition returns `FS_CONFLICT` with `FsConflictDetails`. `capabilities.conditionalFileWrites`, `NodeInfo.conditionalWrites` and `FS_PRECONDITION_UNSUPPORTED` mark support.
- Review gate payloads carry `artifactBundle`, and `decisionArtifactBundleRef` reads it. Add `activeRunDiffQuery` and `activeRunDiffBase` (stack target, then the project default branch, then main); the prefetcher takes a `defaultBranch` option. A prefetch refresh of an opened snapshot keeps it opened and evicts as a prefetch write. Sign-out skips observer withdrawal when the socket is already closed.
- `GatewayResourceCache.retry` accepts an abort signal; an aborted retry sends nothing and writes no result. An authorization refusal settles its callers before the eviction is written, so prefetch stops before another read leaves the cache.
- Add content by identity to the resource store and cache (verified diffs, git blobs and artifacts, size caps, one byte budget shared with workspace snapshots, fetch-time write tokens and aliases) and `createContentPrefetcher`, which prefetches pending gates and active runs with an exact unified-diff applier. Observed `git.diff` accepts `includeUntracked`.
- Export the review-diff identity functions (`reviewDiffHash`, `verifiedReviewDiffHash`, `reviewSnapshotIdentityText`) for clients and the gateway, and add `GitShowResult.id`, batched `git.show` types, `GitDiffParams.includeUntracked` and `GitDiffResult.mergeBaseSha`/`headSha`.
- Persist only approved gateway-status update fields with fixed error text, and accept explicit local or unsupported answers from upstream collectors without inventing a source time.
- Register PR detail, slot PR, review-thread, runner-seat and runner model catalog reads as upstream collectors and runner visible models as an owner-scoped observation, with pure normalizers, sanitized stored-data projections and `observation` on their results.
- Add `CommandMethod` and `PersonSessionMethod`. `releaseCancelledRunSlot` and cache-backed source clients take command-only transports; those source clients read status only from the shared cache.
- Advertise passive PR list and GitHub account observations; observer identities refuse forced checks and persist only verified account fields.
- Add shared upstream collector admission, source observation age/error metadata and an aggregate offline retention limit, with mixed-version refusal instead of client polling.
- Register memory-only PR automation, assessment, analytics and shared copilot observations with canonical selectors and scoped change dependencies.
- Allow combined findings approval and evidence attestation when every review reason explicitly permits accepting findings.
- Share one navigation-only current-view link model across Companion and Command Center, with explicit HTTPS deployment bindings and unavailable reasons.
- Expose slot workspace publication, ownership and recovery identity with shared eligibility for guarded fleet release and update.
- Expose current CI-watch progress and total deadlines so clients use the monitor’s configured windows.
- Expose checklist timing in task progress and per-step worker durations in monthly analytics.
- Add experimental verified node observation admission for shared, nonpersisted worker inventory reads, with mixed-version refusal and structured producer failures.
- Share source-first, deduplicated run reference links between Command Center and Companion; show shared total and current-step elapsed time on the existing metadata line.
- Add shared linked-ticket lookup and operator ticket metadata on runs without changing frozen task inputs.
- Register source-linked PR-completion criteria without replacing original obligations, and bind readiness to acceptance and proof-contract revisions.
- Add the opt-in node file-watch observation contract for explicit deletion and read failures, retaining the existing content-event shape for coordinated node and gateway upgrades.
- Add the experimental ADR-071 resource query cache and store seam, persisted Sources/run/decision/fleet/node/capability/progress observations with shared retention bounds, bounded native history with mobile-compatible cancellation and reader-private native keys, revision stamps, change event, and principal-generation capability contract for coordinated client and gateway releases. Accepted observations remain saved when a connection pauses or a view closes. Automatic refetches respect declared family publish intervals even across slow replies; deferred reads retire with their observers and connection. Saved facts hydrate through offline reconnect attempts, while authority changes fence pending storage reads. Fleet observations share one 2 MB query and leave force-refresh commands outside the cache. Read errors survive disconnects, and saved-data refreshes retain the last failure until a successful replacement arrives. A source change during a failed read schedules one replacement read; authority and not-found refusals remain final. Register bounded backlog, roadmap, work-graph, dispatch-queue and project collections with canonical planning/configuration keys. Project configuration persists within one aggregate 2 MiB bound; previews and registration metadata stay in memory, and commands stay outside cached queries.

## 0.74.0 - 2026-10-28

- PR completion retains evidence without adding reviewer or captured-output holds.

## 0.73.2 - 2026-10-28

- Show only explicit run ticket references; headings and acceptance criteria no longer add tickets.

- Allow a stored run snapshot for progressive display without verifying live action readiness, and keep workspace inspections fresh through slow fleet reads with a shared two-minute bound.

## 0.73.1 - 2026-10-26

- Remove the local CI-parity worker step and its completion receipt requirement.

## 0.73.0 - 2026-10-26

- Expose slot workspace publication, ownership and recovery identity with shared eligibility for guarded fleet release and update.

## 0.72.0 - 2026-10-25

- Share one navigation-only current-view link model across Companion and Command Center, with explicit HTTPS deployment bindings and unavailable reasons.

## 0.71.1 - 2026-10-26

- Retain reviewer launch policy and distinguish farm-caused fallback settlements so recovery preserves the review budget.

## 0.71.0 - 2026-10-25

- Register source-linked PR-completion criteria without replacing original obligations, and bind readiness to acceptance and proof-contract revisions.

## 0.70.2 - 2026-10-24

- Track per-run update-branch review admissions and share bounded budget projections between the gateway and activity labels, preserving feature PR history.

## 0.70.1 - 2026-10-24

- Preserve operator notes when returning publication findings to the worker, without accepting client-supplied findings.

## 0.70.0 - 2026-10-23

- Add optional CI-watch progress and total deadlines; wire protocol remains 0.63.0.

## 0.69.0 - 2026-10-23

- Expose current-attempt checklist timing and monthly worker step durations; wire protocol remains 0.63.0.

## 0.68.0

- Add source-first run references and live/frozen elapsed metadata labels; wire protocol remains 0.63.0.

## 0.67.0 - 2026-10-23

- Share one explicit person approval for accepted review findings and attestable evidence-policy gaps, with both receipt reason fields.

The SDK release keeps the node-gateway wire protocol at 0.63.0.

## 0.66.0 - 2026-10-23

- Add linked-run ticket metadata, shared lookup and the metadata setter contract.

## 0.65.0 - 2026-10-23

- Share configurable review verdict policy and severity definitions across review instructions and result validation.
- Keep the shared CI checklist step minimal and describe receipt reuse.

- Share the held worker recovery step so Resume follows a blocked review-fix without restarting completed primary work.

This SDK release keeps the node-gateway wire protocol at 0.63.0.

## 0.64.1 - 2026-10-22

- Record when another run reclaims a cancelled replay hold so retained replays report why the slot is unavailable.

This SDK patch keeps the node-gateway wire protocol at 0.63.0.

## 0.64.0 - 2026-10-22

- Share review finding locations by immutable revision and content identity, preserving file and line across comment reordering and link restoration.

This SDK release keeps the node-gateway wire protocol at 0.63.0.

## 0.63.0 - 2026-10-21

- Person claim confirmations can retain bound review-finding settlement references. Shared review policy counts qualified evidence findings as settled while preserving the original review verdict and code findings.

## 0.62.0 - 2026-10-21

- Failed runs stay in Active until archived, even after their resources are released. Gateway, Command Center and Companion share this rule; done and cancelled runs stay out. `hasUnsettledRunExecution` preserves the execution checks for PR ownership, work graphs, family workflow outcomes and dispatch conflicts.

## 0.61.0 - 2026-10-21

- A review lineage no longer needs a PR (ADR-063 Amendment 5): `ReviewContinuationContext` makes `repository`/`prNumber` optional and adds the run `familyId`. `ReviewSessionTrace.fallback` (`ReviewSessionFallback`) records why a re-review ran a delta-scoped COLD and the ranges it compared, and `AgentContext.reviewFallback` keeps it for a reattach after a restart, with the new `reviewed-head-not-ancestor` refusal reason. `ReadyGatePayload.reviewLineageOptions` (`ReviewLineageOption`) lists the lineages a gate Request Review can continue and whether each session is available.
- `gateActionsForReadiness`, `gateReasonsForAction`, `advancingGateAction` and `acceptReviewFindingsAvailable` are exported: the one gate action availability rule the gateway and clients share. `RunGateReadiness` adds `findings` and `findingsDigest`; the publication approval adds `acceptedFindings`, `reason`, `headSha` and `approver`; `run.resolveDecision` takes `findingsDigest`, which `buildRunResolveDecisionParams` fills in for `approve-publish-unresolved` (ADR-065 Amendment 8).
- `RuntimeCapabilityLease.cleanupUnreachable` holds the `cleanupFailure` of a release action that could not reach the slot's node. The gateway retries that cleanup when the node reconnects.
- `VIEW_QUERY_PARAMETERS` accepts the evidence review's `review`, `reviewFile`, `reviewAt` and `reviewCheck`, so a shared review link opens on the same criterion, file, moment and step check.

## 0.60.0 - 2026-10-20

- `reasonWithoutRemedy(message, spent)` is exported: the wording a gate reason keeps when its remedy is not offered, shared by clients and the gateway.
- HUD readability (ADR-034 Amendment 7): `hudIntentDisplay` web style draws the intent at 16px/20px, weight 600, with no clamp, ellipsis or max height; native keeps two lines at 13px/17px (`HUD_NATIVE_INTENT_*`). `HUD_INTENT_MAX_LINES` is a nominal 3, `HUD_PANEL_BOUNDS.card` is 500px wide and web heights are nominal. New `hudFinishedLine` returns the discreet `✓`/`✗` line for the step that just finished, with `HUD_FINISHED_*`, `HUD_NATIVE_FINISHED_*` and `HUD_COLORS`.
- `gateWaitReason(decision)`, `gateDisplayReasons(decision)` and their `GateDecisionFields` input are exported, so every screen derives an open gate's actionable reason from one rule. A listed reason whose remedy the gate does not offer keeps its finding, not the instruction.
- A blocked run whose human gate decision is open reads `Needs your decision` with the gate's first readiness reason whose action the gate offers (`Review rounds spent: N issues open` when fixing is no longer offered) (`deriveRunLifecycleView`, `runStepDisplayStatus`/`Detail`, new `runDisplayStatus`), instead of Blocked; its gate step is not marked blocked. A `human-gating` run at its open gate gets the same label and badge. A blocked run with no open gate still reads Blocked. `openHumanGateDecision`, `HUMAN_GATE_DECISION_TYPE` and `isBlockedAtOpenHumanGate` are shared here (Companion and CC reuse them).

## 0.59.0 - 2026-10-19

- `Run.reviewRoundSettlements` records reviewer attempts that ended without a verdict. `ReviewRoundBudget` adds `noVerdict` and `noVerdictLimit` (`REVIEW_NO_VERDICT_LIMIT`, 3), and `reviewRoundBudgetLabel` formats the gate line with the no-verdict count once there is one (ADR-063 Amendment 2). `RunEngineState.workspaceReviewDispatchGeneration` records the engine generation a workspace review admitted its round at.

## 0.58.0 - 2026-10-19

- `cancelledRunHoldReason`, `cancelledRunSlotHold`, `cancelledRunSlotChoices` and `releaseCancelledRunSlot`: the shared view model for a slot a cancelled run keeps for replay (ADR-054 amendment, 2026-10-19), with its release (`slot.release` with the run as expected owner and `forceReset`). `SlotReleaseResult` (`released`, `reason`) types the `slot.release` result.
- A pipeline visual reviewer no longer returns a closure identity. The runner schemas (v1 results and v2 retained rows) drop `closureIdentity` and still list every property as required, as strict structured output needs. `nativeStructuredResult` drops a closure identity sent by a runner on the earlier schema before validating. `PipelineVisualReviewerJudgments`, `PipelineRepairReviewerJudgments` and `PipelineRepairReviewerApplicability` type what a reviewer returns; `PipelineVisualJudgments` stays the bound result.
- A blocked run shows its reason and the step it stopped at. `deriveRunLifecycleView` takes the run's `error` and labels a blocked run `Blocked: <reason>` (the error's first non-empty line, from `blockedRunReason`), or `Blocked` without one. `runStepDisplayStatus` returns a step's `RunStepDisplayStatus`: `blocked` for the last step of a blocked run that is neither pending nor skipped, and `skipped` for a cancelled run's unfinished steps. `runStepDisplayDetail` returns the reason on that step (or the step's detail when the run has no error) and the step's own detail elsewhere.

## 0.57.0 - 2026-10-19

- Proof mode `review` (ADR-062 Amendment 18) joins `RecipeClaimProofMode`, its validation, the recipe-v1 schema and `ACCEPTANCE_PROOF_MODES`; a `review` proof target needs no covering node, `acceptanceVerdictLabel` reads such a claim as "Checked in review" or "Awaiting code review", and `RecipeVisualReviewAuthority.codeReviewCertified` and `WorkerTerminalContractDocument.publicationReview` carry the gateway's code-review facts.

## 0.56.0 - 2026-10-19

- Runs gain the `needs-decision` status (ADR-065 Amendment 7): a run whose worker delivered a result that review or a completion prerequisite did not accept waits for a person. The `result-decision` payload carries the reason, the findings or refused prerequisite, the delivered head or report and three actions (`send-back`, `accept-result`, `close-result`) with their availability; `Run.resultDecisionReceipt` records the choice; `RunResolveDecisionParams.reason` carries its written reason. New helpers `hasDeliveredResult` and `isHeldForResultDecision`; `isSuccessfulRun` counts an accepted result as a success and a closed one as not; the refused-completion helpers also accept `needs-decision`; `deriveRunLifecycleView` labels it "Needs decision". `RunAnalyticsRecord` gains `resultDecision` (`ANALYTICS_RECORD_SCHEMA_VERSION` 2). `deriveRunLifecycleView` gives it the activity label Needs decision, so run lists and the CLI say what it waits on.
- `RunDecisionActionInput.reason` and `buildRunResolveDecisionParams` carry a result decision's written reason to `run.resolveDecision`: trimmed, and sent only when not empty.
- `RecordedEvidencePolicy.stillFormat` (`'webp' | 'png'`, type `EvidenceStillFormat`) chooses the format of the stills recipe-runner writes; `DEFAULT_RECORDED_EVIDENCE_POLICY.stillFormat` is `'webp'` (ADR-062 Amendment 17).
- `isRunArtifactMediaPath`: an image the clients show inline (`isRunArtifactImagePath`) or a video. `isPublishEvidenceArtifact` uses it, so WebP stills are publishable evidence. The path checks moved to a leaf module and are still exported from `runs/evidence-summary`.

## 0.55.0 - 2026-10-18

- Acceptance ledger rows carry an optional `recipeRunId`, the QA case execution a row came from, and `acceptanceRowExecution` resolves a row's execution. The ledger validator checks a row's moments against that execution.
- `isSettledCompletionFailure`: a refused completion counts as settled once its workspace is discarded (`gatePrerequisiteDiscardedAt` on the refused step) or the run is archived (`archivedAt`), and `isActiveListRun` stops counting it. `refusedCompletionStep` returns that refused step.
- `FamilyObservabilityRunSummary.active`: whether the run counts as active by `isActiveListRun`, set by the gateway because summaries carry no step outputs.
- A run draft's source line reads "(run selection)", and an empty branch input no longer counts as a selection in the line or the summary.
- Family readiness counts active runs with `isActiveListRun`: a failed run that still holds its resources counts as active (not failed or settled) and blocks self-learning eligibility as an active run.
- `listProjectTaskRoots` skips only links that do not resolve (ENOENT, ELOOP, EACCES, EPERM, ENOTDIR); any other stat failure, such as EIO or EMFILE, is rethrown instead of dropping the project.
- Add `listProjectTaskRoots` and `ProjectTaskRoot` to `node/farm-layout`: one enumeration of project task roots (real and linked project dirs, no files).
- Add `@farmslot/protocol/node/farm-layout`: `ORCHESTRATOR_TASK_DIR`, `resolveProjectsDir` (honours `FARMSLOT_PROJECTS_DIR`) and `orchestratorTaskRoot`, the one definition of where the gateway keeps run task folders.
- Source status keeps a failed read visible over a context that was empty, and a run draft's line names the selected branch or main.
- Move run family grouping here from Command Center and Companion: `groupRunsByFamily`, `sortRunsForFamilyView`, `selectRecentRunFamilyGroups` and `RunFamilyGroup`. A family's `activeCount` uses `isActiveListRun`. Remove `ACTIVE_RUN_LIST_LIMIT`: `run.list` `active` is never truncated.
- Add gateway-derived identity generation fields (ADR-051 Amendment 5): `ownerGeneration` on PR monitors, monitor policies, teams, trigger rules, rule actions, review submissions, contributions, PR work review owners and `AssessmentRecord`; `PRTeamProfile.notificationPrincipalGenerations`; `Run.createdByPrincipalGeneration`, `Run.requestedByPrincipalId` and `Run.requestedByPrincipalGeneration`; `QueueItem.delegatedOwnerPrincipalId`; and an optional `delegatorPrincipalGeneration` in the project visual claim review policy. Requests that supply these fields are refused.

## 0.54.0 - 2026-10-17

- Add the shared run-list view model: `isActiveListRun` (nonterminal, or failed while it still holds resources after a refused completion prerequisite), `selectRunList`, `slotMachineMap`, `mergeRunsById` and `ACTIVE_RUN_LIST_LIMIT`. `isCompletionPrerequisiteFailure` moves here from the gateway.
- Add the Send back repair contract: `RecipeRepairScope`, the engine claim-source selection, the `pipeline-visual-judgments-v2` applicability result, the run-store repair record and a receipt/repair `FeedbackCandidate` variant; the shared decision request sends Send back with no selection data.
- Live source status: `ResourceChangedPayload` (proposed ADR-071 shape), `ResourceKey`/`ResourceRevision` from the new `client-cache` entry, `sourceResourceChanges` and `SourceChangeFeed`, and controller rereads when the gateway's source revision advances. Source views report `hidden` and a one-line `line`; `readOnlyReason` is removed.
- Add `RunTaskExecution` and optional `RunEngineState.taskExecution`, the start of the dispatch that began the current task identity.
- `extractRunArtifactManifest` keeps a gate's recorded metadata for files the run output captured again, skips host paths and prose in step outputs, and shares `isRunArtifactImagePath` with clients.
- Add `extractRunArtifactManifest`, the one run artifact extractor for Command Center and Companion; it includes captured run output and keeps source metadata.
- Expose optional dev deployment worker CLI verification health on node and fleet metrics.
- Expose optional provider probe status, load, retry and retained mismatch diagnostics.
- Project skipped code review as a nonblocking publication disclosure.
- Expose optional Viewed-file diagnostics on review publication receipts and slot posting gates.

## 0.53.0 - 2026-10-16

- Add inherited acceptance references and shared criterion binding, with per-flow fresh-proof requirements.

## 0.52.0 - 2026-10-16

- Bind pipeline visual verification to native review commands and publication approval receipts, with no person-only policy or project setup.
- Detect pinned provider CLI drift across node and SSH shell paths, report unhealthy nodes, and verify exact-version global rollout.

## 0.51.0 - 2026-10-16

- Share existing template provenance validators with node-local hosted task initialization.

## 0.50.0 - 2026-10-16

- Allow authenticated person visual confirmations without a written reason; retain rationale for issues and delegated reviews.

## 0.49.0 - 2026-10-16

- Declare person-device exchange, refresh, listing and revocation with one shared client for renewal, expiry and sign-out; retain device-session identity in human approval receipts.
- Report retired review execution cache paths from run cleanup, including dry-run previews.

## 0.48.0 - 2026-10-15

- Describe validated operator waits and their shared run activity label without changing run status.
- Add gateway-retained artifact references and the run.bundle.retain recovery contract; artifact links preserve their capture digest and availability.

## 0.47.0 - 2026-10-15

- Expose scoped review-budget grants and the effective review limit.
- Declare initial resource proof modes in selected templates and share read-only admission with stored-plan precedence.

## 0.46.0 - 2026-10-15

- Expose verified review exceptions so publication actions match their gate prerequisites.
- Resolve QA profiles from an explicit or policy id, an optional project default, or the sole profile; return typed choices for ambiguous requests.
- Add the shared Sign out / switch account control to forget this device login and disconnect until explicit login or pairing.

## 0.45.0 - 2026-10-15

- Add typed retained-run stack attachment to the existing work-graph RPC.
- Expose explicit retired principal-id replacement and identity generations while retaining retired credential ids.
- Retain optional AC/role capture annotations and original execution/source identities with immutable comparison dependencies.
- Add project-authorized delegated visual judgments with checked media and person-only claim policy.

## 0.44.0 - 2026-10-15

- Remove obsolete credential origins and expose guarded principal retirement and explicit HTTP credentials for transfer diagnostics.
- Add provenance-bound branch-maintenance checkpoint and operation contracts for repeated stack updates and recovery.

## 0.43.1 - 2026-10-14

- Treat live conformance HUD observations as advisory while retaining required capture, artifact and cleanup proof.
- Add attested exact-head human PR adoption receipts and the run RPC contract.
- Clarify engine ownership of current acceptance projections and display-only retention of historical verdicts and links.

## 0.43.0 - 2026-10-14

- Define authenticated, moment-bound visual review receipts and the public human review operation.

## 0.42.0 - 2026-10-14

- Retain device capability placement requirements in run engine state across slot re-selection.
- Share the publication evidence-manifest contract between the engine and publication consumers.
- Define verified human claim-override receipts, selected-execution binding and shared review projections.
- Validate enabled-state wait inputs through shared action relationships for recipe nodes and direct transports.
- Treat file assertions as assertions for declared retry resolution; file-content proof still requires an executed non-blank expectation.
- Expose scoped source selection contracts, shared status/picker state and a retry-safe source command client that retains partial-sync diagnostics.
- Add graph-owned planning retry with typed request/result and retained retry reasons.

## 0.41.0 - 2026-10-13

- Share the existing retained-attempt pointer validator with task artifact checks and gateway consumers.
- Add typed human evidence-policy attestation actions, reasons and decision receipts.
- Declare versioned source locks, exact source receipts and run input provenance.
- Honor HUD top/bottom placement through automatic progress and capture the painted final outcome.
- Keep frozen recording dependencies out of selectable publication media.
- Require a valid farm-owned QA preset during project pack admission and gateway support sync, with a missing-flow error and configuration hint.
- Include the retained package display path in evidence review snapshots.
- Share plain run titles across clients, deriving HTML and Markdown headings with bounded display text.
- Distinguish missing retrospective turn and code-delta capture from observed zero.
- Keep saved reviews readable on the phone after publication closes, with the original verdict, reviewed SHA and full report. Requested choices stay separate from confirmed publication.
- Add an opt-in selected-package metadata projection to the existing run recipe-artifact query (ADR-062).
- Share the five-round review budget and its gate display independently of passing-review counts.

## 0.40.0 - 2026-10-12

- Validate bounded `watch_logs` windows and require explicit file scope for output-derived log paths.

- Share gate prerequisite reasons and presentation for fixing, reviewer failure and reconciliation states.
- Share review finding curation and bind publication choices to the reviewed content.

- Share roadmap delivery grouping and outcome filters across clients.

## 0.39.0 - 2026-10-12

- Allow project packs to declare default static recipe check invocations.

- Share selected-flow requirement validation and scoped compatibility across gateway and clients, including template parameters and positive evidence for static and live checks.
- Bind live recipe conformance to named runtime and teardown proof targets, retained artifact digests and typed capture metadata.

- Declare optional recording-target resource claim bindings for scoped recording admission.

- Define automatic registered claim evidence and original recording segments, with checked timeline identities and one shared acceptance validator (ADR-062).
- Expose shared snapshot and current-check views for CI decisions.
- Carry frozen deterministic checklist commands and verified local CI receipts into publication packages.
- Replace runner-diversity review contracts with WARM/COLD selections, ordered review sequences and separate-session review provenance.

- Keep recipe HUD intent on two bounded lines through the shared display policy, with authoring warnings above 80 characters and errors above 120.
- `RUNNER_MOBILE_KEY_PROFILES` and `runnerMobileKeyProfile()`: the extra phone terminal keys (the Companion runner row) for claude, codex, cursor, grok and pi, each key recording the CLI version and documented binding it was checked against. `TmuxWorkerSummary.processRunnerIds` (optional) lists the runners whose process matchers hit the pane command, and `TmuxWorkerSummary.linkedRunner` names the linked run's runner only on the pane its worker context records exactly.
- Export the publish-approval action set (`PUBLISH_APPROVAL_ACTIONS`, `isPublishApprovalAction`) and the review-depth helpers (`defaultReviewDepthPolicy`, `effectiveRequiredReviewCount`, `isQualifyingIndependentReview`) so clients guard publish gates with the gateway's own rules.
- Share candidate slot selection, improvement Apply routing and validation outcomes between operator clients.

## 0.38.0 - 2026-10-11

- Declare connection-scoped node execution and cancellation support.

- Add `run.refreshPublishedEvidence` for refreshing a finished run's existing PR evidence through the upload/render pipeline, with selected keys, hosted URLs and a posted-body receipt.

- Workspace pool policies may omit allowedMachines; admission binds them to the configured pool registry while explicit and model lists still narrow access. Slot policies and native authority keep their existing requirements.

- Provide shared file:line portability validation for project packs, including home aliases and SSH hosts. Copied packs retain their ignore rules; control test source stays hashed while runtime references remain checked.
- Park consumers share the original slot identity after rehoming, including the legacy run-slot fallback used by dispatch guards.

## 0.37.0 - 2026-10-11

- Declare portable project providers and ordered libraries, and record recipe conformance evidence bound to source, target selection, trust, invocation parameters and effective library paths. Slot reverse lookup refuses ambiguity and supports explicit selection while preserving local-host preference.

## 0.36.0 - 2026-10-10

- Validate video interruption metadata in artifact manifests, rejecting invalid frame counts, media times, causes and placement on other artifact types. Preserve a provider's zero count when timing is unavailable.

- `ReviewWorkspaceSupportBinding.references` (optional): consumer checkouts (`name`, `path`, `headSha`, `dirty`, or `missing: true`) a static review reads, recorded once on the execution node. Existing bindings remain readable.

## 0.35.2 - 2026-10-10

- Recipe templates index arrays: `{{outputs.node.items[0].field}}` (or `.0.`); on an object both read key `0`. One grammar (`parseRecipeTemplate`, `replaceRecipeTemplates`, `findUnsupportedRecipeTemplates`) is shared by validation, trace intent matching and the recipe runner. Recipe validation reports a `{{params.` or `{{outputs.` it cannot parse as `workflow.invalid_template` instead of letting it reach an action as literal text; any such text in a `call` ref is `workflow.dynamic_call_ref`, and the published schemas reject it there.
- `RunEngineState.reviewedInputs` no longer covers the PR description: editing it never makes self-review run again or holds approval. Fingerprints recorded with the description keep matching until HEAD or evidence changes, except that a description edit on such a record re-runs self-review once, after which the new fingerprint is recorded. Doc change only; the shape is unchanged.
- `ReadyGatePayload.currentDescription` (optional): the title and body Farmslot will publish when they differ from the reviewed package, and after publication the ones it published, with `publishedAt`. Not part of the package hash. Existing stored gates remain readable.
- `TaskProgressResult.acceptanceEvidenceLinksError` (optional): why the evidence manifest behind the acceptance fallback could not be read, so clients can tell an unreadable manifest from one that covers no criterion. Never a ledger error.
- Suite verdicts take an optional `evidence_incomplete` (`reason: 'capture_interrupted'`, `detail`, `evidence_path`), valid only on a `fail` verdict: the case failed only because its recording was interrupted, not on product behaviour. The validator and the published `recipe-suite-result-v1` schema accept it (`RECIPE_SUITE_EVIDENCE_INCOMPLETE_REASONS`, `RecipeSuiteEvidenceIncomplete`). `CAPTURE_INTERRUPTED_REASON` and `CAPTURE_EVIDENCE_INCOMPLETE` (`evidence incomplete (capture interrupted)`) are the reason and the words every report uses.

## 0.35.1 - 2026-10-09

- `RecipeRecordingInterruption` (`frames`, `mediaTimeMs`, `cause`) and `RecipeArtifactManifestEntry.interruption` (optional): a video kept after its recording stream stopped early holds the frames captured until then. `recipeTraceEntries(trace)` reads a trace.json document's entries in either shape.
- New `@farmslot/protocol/node/loopback-host` subpath exporting `isLoopbackHost`, the single loopback-host check shared by the gateway's bind/auth checks and the CLI.
- `VIEW_QUERY_PARAMETERS` accepts `artifactAc`: a run-detail artifact link that names the acceptance criterion whose evidence the lightbox was stepping through, so a reload or shared link reopens the same set.
- `AcceptanceStatusSource` (`ledger` | `evidence-manifest`) and `AcceptanceEvidenceLink`; `TaskProgressResult.acceptanceSource` and `acceptanceEvidenceLinks` (optional) carry the run-detail fallback for a run with no acceptance ledger. Links are display-only and never a verdict.
- `defaultBranchRepoBlocker(state, defaultBranch)` names why a slot repo cannot check out the project's default branch: no origin fetch refspec stores it in `refs/remotes/origin/<branch>` (a `--single-branch` clone, or a refspec with no destination), or no local or `origin/` ref for it. `defaultBranchProbeCommand` and `readDefaultBranchProbe` are the one probe the gateway and CLI run for it; a failed git read or output cut short gives no verdict. `SlotStatus.repoBlocker` (optional) carries that reason from fleet refresh; `DispatchCandidatesParams.skipPrepare` and `DispatchPreviewParams.skipPrepare` (optional) let a dispatch that keeps the checkout still use that slot.

## 0.35.0 - 2026-10-09

- Add `@farmslot/protocol/node/slot-by-repo`: `findSlotByRepo(poolDir, realTarget)` (the slot whose `repo` is the checkout, preferring this machine's pool), `isIgnoredPoolFile(file, env)` and `resolveSlotPoolDir(env)` (FARMSLOT_POOL_DIR, else `$FARMSLOT_ROOT/pool`, else `~/farmslot-node/pool` when it exists, the node deploy directory; with the source it came from). slot-config and recipe-cli share it. Release this protocol first: recipe-cli needs the subpath, and recipe-runner, adapter-sdk and recipe-cli re-pin it in the same cut.
- `RunStep.queuedMs`, `RunStep.queuedSince` and `RunStep.lastProgressAt` (optional): time a step waited for a slot, a resource claim or the dispatch queue, when its current wait began (an open wait counts as queue time until it ends), and when it last made real progress. `Run.queuedAt` (optional): when the dispatch-queue item that created the run was queued. `RunResourceWait.heldStep` (optional): the run step a capability-claim wait holds up, fixed when the wait starts. `runStepQueuedMs` gives a step's queue time including an open wait on a running step, `closeStepWait` closes that wait into `queuedMs` when the step stops, `runStepExecutionMs` its execution time (duration or elapsed minus the waits inside it); `runDispatchQueueWaitMs` the wait before the run existed. Existing stored runs remain readable.
- `RunEngineState.reviewedInputs` (optional): fingerprint of the slot HEAD, PR description and evidence files the last passing self-review was given, when it was recorded, and `rerunFor`, the changed state self-review already ran again for. `RunEngineState.reviewInputsAtLaunch` (optional): the same fingerprint taken when the latest review document was written. Existing stored runs remain readable.
- Work-graph edge condition `published` and optional `Run.stack` (`RunStack`) for stacked runs: the upstream node, run, PR and head branch a run starts from, the commit it branched at, and the base its PR was moved to after the upstream merged. Existing stored runs and graphs remain readable.
- `Run.statusChangedAt` (optional): when the run's status last changed, stamped by the gateway. Absent on older runs.
- The acceptance contract's comments name both writers of `artifacts/acceptance-status.json` (`farmslot-agent ac` and recipe runs with a task dir). No type or behavior change.
- `catalogDefaultRunMode` derives the omitted run mode from execution-template `defaults`: a flow with an interactive rule and a general rule defaults to autonomous, the same rule a default worker template with an interactive sibling follows.
- Register the `artifactView` Command Center link parameter, which marks an artifact opened in the step inspector's own viewer.
- `RunProbeWorkerSignalResult` gains `resumable` (set on a blocked run): the signal lets `run resume` continue it.

## 0.34.0 - 2026-10-02

- Add optional native exit diagnostics, queued input receipts, recovery hints and provider process identities, plus an explicit external-worker adoption operation. Existing stored runs remain readable.
- Default Codex to GPT-6.1 Sol with reasoning levels through ultra while retaining GPT-6 Sol in model pickers. GPT-6.1 Sol cost remains unavailable until a verified rate is configured.
- Share static-review replay eligibility between clients and the gateway while preserving saved-report recovery.

## 0.33.0 - 2026-09-29

- Add optional task operation observations alongside checklist progress.
- Restore runner catalog and model preference contracts, including per-user default selection and reset; default Cursor to Claude Opus 5.5 high without Fast mode.

## 0.32.0 - 2026-09-28

- Define optional project-neutral recording timelines for frame navigation and trace-linked action/proof markers, including clock uncertainty and artifact binding.
- Separate reviewed execution closeout from successful validation when deriving run and dependency readiness.
- Share the Command Center view-link contract between the UI and desktop copy, open and saved navigation.
- Describe retained run output and digest-bound output-review decisions independently of publication.

## 0.31.0 - 2026-09-27

- Add `validateVisualReviewSourceDocument`, `validateVisualReviewFeedbackDocument`, and `createVisualReviewFeedbackDocument` so every renderer validates and exports the same visual-review documents (capture sizes must be positive when given); the document shapes are unchanged.
- Document recovery preparation precedence for explicit skip requests and selected profiles.
- Default Codex dispatches to GPT-6 Sol, offer GPT-6 Luna, and hide GPT-5.4/5.5 from model pickers while accepting existing selections.
- Retain the exact CI fix prompt in agent contexts so a gateway restart can safely recover pending delivery.
- Add a typed check that refuses new full-live independent review loops and points runtime validation to the QA flow; remove `ReviewContinuationPayload.fullLiveAvailable`, since review continuation no longer offers a full-live action. `DispatchQueueUpdateParams.pendingReviewPlan` replaces a queued review plan in place.
- Define the three opt-in suggestion requests and responses for static review, Co-Pilot context and review routing.
- Add the official `ui.scroll_to` action with `UI_SCROLL_TO_PARAMS_SCHEMA` (surface, semantic target, measurable visibility anchor, alignment, HUD-safe viewport policy, visibility verification, settlement); action manifests must require string `surface_test_id` and `target_test_id`.
- Group retained assessment usage, cost provenance and latency by consumer, provider and model for operator comparison.
- Carry an optional failure-assessment reference with a run decision resolution and its saved result.
- Define advisory acceptance-evidence RPCs and assessment records for a recorded criterion and named text evidence.
- Allow admitted decision context on saved assessment records for later operator review.
- Include the selected slot resource blocker in profile-fit suggestions.
- Support plain structured judgments alongside optional native probabilities, with explicit choice vocabularies for feedback and evaluation.
- Define optional pending-decision advice RPC and assessment reporting contracts.
- Allow per-flow terminal acceptance rules and carry the provider's last health-check time in run posture.
- Support GPT-6 Sol reasoning efforts for Codex selections.
- Add experimental, opt-in advice for recorded development failures with approved text, durable request limits, explicit retries and shared assessment history.
- Remove the unreachable PR-preview assessment field; retain historical assessment records.
- Add assessment history, feedback and effectiveness report contracts with explicit uncertainty.
- Add provider-neutral structured-assessment contracts, eval axes/scorer kind, and optional review-intake advisory data.
- Record runner-native prompt acceptance separately from model-written task progress for review startup.
- Add provider/account inventories to runner snapshots, separating configured credentials, readiness, identity and host scope.
- Persist prepare branch intent so early retries can distinguish a never-created branch from a lost work branch.
- Add the admin-only gateway.update operation and checkout update progress to gateway.status.

## 0.30.0 - 2026-09-20

- `compileGlob` is the one glob-to-regex compiler for path filters, with `anchored` (git pathspec, root-anchored) and `segment` (gitignore-like) anchoring and a case-sensitivity option; diff-view test patterns use it, a pattern with character-class syntax is now rejected with a warning (and dropped from the effective list) instead of matching the brackets literally, and a double star not followed by a slash and not trailing is a plain star, as git and gitignore read it.
- Child checklist units (ADR-060): a parent checklist step can own one child checklist plus signal under `subtasks/`.
- `subtask` joins `AGENT_ROLES`. It is not a nested-loop role and never a session target: clients validate a requested role against the new `DISPATCHABLE_AGENT_ROLES`.
- `WorkerSignalParentLink` and `SubtaskSignal` describe a child signal and the parent step it hangs off.
- `subtaskPaths`, `SUBTASKS_DIR`, `SUBTASK_INDEX_FILE`, `SUBTASK_ID_PATTERN` and `SubtaskIndex` name the `subtasks/` layout.
- `isSettledSubtaskStatus` says when a child releases its parent step (`complete` or `done`; a `blocked` child keeps it), and `isWorkerSignalStatus` narrows an untyped signal status without a cast.
- `TaskStepProgress.subtask` carries the child projection, and `shouldAcceptTaskProgressUpdate` accepts a child update whose new `parentChecklist` matches the run's active checklist pair.
- `RunMetrics.subtasks` records each unit's parent step, source, status, step count and duration, and a gate summary's `checklist.subtasks` carries per-child step durations plus the unit's source, so child cost survives task-directory pruning and a retrospective names the skill or template, not only the id.
- Acceptance-criteria ledger (ADR-060): `AcceptanceStatusLedger` / `AcceptanceCriterionStatus` describe `artifacts/acceptance-status.json`, with `ACCEPTANCE_STATUS_ARTIFACT`, the `proven | weak | missing | untestable` and `state | visual | mixed` vocabularies, positional `AC-<N>` ids (`acceptanceCriterionId`), `validateAcceptanceStatusLedger`, `summarizeAcceptanceStatus` and `renderAcceptanceCoverage` (the coverage table workers hand-write today). `WorkerTerminalContractDocument.acceptance.allowWeak` lets a flow waive weak verdicts.
- Acceptance ledger surfaces: `TaskProgressResult.acceptanceStatus` and `acceptanceCriteria` carry the run's verdicts and its registered criteria on the progress read and broadcast, `ReadyGatePayload.acceptanceStatus` and `FamilyObservabilityRunSummary.acceptanceStatus` carry the ledger to the gate and the retrospective, and `acceptanceCriteriaView` pairs registered criteria with their verdicts (null while unjudged). `summarizeAcceptanceStatus` takes the registered criteria and reports `unrecorded`, so a count reads against how many criteria the run has rather than how many were judged.
- `WorkerTerminalAcceptanceRules.require` opts a project into ledger enforcement; it defaults to false so a template that writes no ledger is unaffected.
- Acceptance ledger review fixes: `renderAcceptanceCoverage` takes the registered criteria so a partial ledger cannot report `1/1 PROVEN` for a task with three criteria (a criterion with no verdict is a `NO VERDICT` row and the overall line names the count), `TaskProgressResult.acceptanceStatusError` and `ReadyGatePayload.acceptanceStatusError` carry a read failure so clients can say the ledger is unreadable instead of showing nothing, and `FamilyObservabilityRunSummary.acceptanceSummary` carries the tally so a retrospective needs no second read.
- Diff views classify changed files as `code` or `test`: `DEFAULT_TEST_FILE_PATTERNS`, `compileTestFileMatcher` (segment / directory / anchored glob rules, project patterns capped), `summarizeDiffKinds`, a `kind` on each `git.branchDiff` file, and `testFilePatterns` on the result.
- `isSettledBlockedRun` names a blocked run with no running step and no pending decision; the gateway and Command Center use it to offer archiving.
- Independent-review `retryCount` is the max of the persisted field and spent attempts so a wiped `0` cannot hide a spent loop. Exhaustion (and the dangerous bypass) stays visible when the package HEAD has moved since the last extra-review; `latestExhaustedIndependentReview` no longer takes a prepared-package argument. Pipeline progress labels include independent-review (`human-gate`) while an extra-review checklist is running.
- Doc comments: `checklistStepName` names `mark` among its consumers, and a checklist event `label` is documented as the step name. No code change.

## 0.29.0 - 2026-09-18

- Checklist and signal rules every client must agree on are now protocol exports instead of gateway-private code: `isTerminalWorkerSignal` / `isTerminalWorkerSignalStatus` (complete, failed, done, blocked; unknown is never terminal), `checklistStepName` (the bold lead of a row, numbering kept) and `checklistNumberingMismatches` (a generated checklist whose visible labels drift from `mark N` positions). Harness views that re-implemented these disagreed with the gateway on which signals are final and how a step is named.
- Independent-review status records `retryCount` / `maxRetries` / `maxRetriesExhausted`, and publication gates can approve with `approve-publish-unresolved` after that cap.
- Independent-review loops accept an optional `effort` (thinking / reasoning level) alongside `model`. Reviewer agent context and independent-review status persist that effort so restart recovery can relaunch the same thinking level.
- `gateway.status` reports rolling-hour GitHub GraphQL spend by caller (`githubQuerySpend`).

## 0.28.0 - 2026-09-17

- Execution-template references and catalog options no longer carry `runMode`; run mode remains a run-level input on default rules and catalog queries. Records persisted with the old field still validate.
- Add `pi` as a review/worker runner id, `DEFAULT_PI_MODEL` (`grok-4.6`), and harness-wide `PI_THINKING_LEVELS` / `DEFAULT_PI_THINKING` (`medium`).
- Add `FeedbackCandidate`, `FeedbackConsumption` and `KnowledgeDestination` contracts; retrospectives carry `feedbackCandidates`/`feedbackSummary`, learnings drafts carry their canonical `targetRepo`, destination and unconsumed feedback, and PR monitor feedback signals record the reviewed commit.
- Allow lightweight farm-owned QA input field declarations with admission validation.
- Expose explicit tmux session termination with an inventory capability and expected process identity.
- Retain a digest of the submitted review body so retries can reconcile an uncertain publication.
- Allow terminal requests to target an allocated review run without a slot.
- Expose managed-workspace review support in the native runner catalog.
- Define farm-owned QA presets with JSON skill inputs and explicit legacy review migration contracts. Resolve static-review publication opt-in and overrides independently, retaining their policy source.
- Add machine-owned static-review workspace placement and retained source/support bindings, while keeping runtime reviews and repairs on slots.
- `run.rereviewLatestHead` starts a continuity review round on the PR's current head for a blocked or finished review-pr run.
- `PRStatus` carries `reviewVerdicts` (each reviewer's standing APPROVED / CHANGES_REQUESTED), `reviewRequests` (teams and users GitHub still waits on) and `pushedAfterChangesRequested`.
- `pr.list` accepts `force` and returns `fetchedAt` / `refreshing`; new `pr.list.updated` event (`PRListUpdatedPayload`) carries the gateway's refreshed list.
- `computePRRecommendation` accepts `changesRequested`; a PR whose GitHub review decision is CHANGES_REQUESTED is recommended NEEDS_ATTENTION (after conflict, failing checks and actionable comments) instead of IN_REVIEW.
- `RunDecision.payloadTrimmed` names the payload keys `run.list` left out; absent on `run.get`, `run.forSlot` and run events.
- Define authenticated administration of native node owner assignments and the authenticated client workspace-access capability.
- Define native worker transport, worker-capable runner choices, leased agent contexts, task-scoped replay, native parking recovery handles, named native configuration references and input controls pinned to a run and process generation.

## 0.27.0 - 2026-09-13

- `SlotStatus.readiness` carries the harness readiness record (`ReadinessRecord`, the `sandbox.json` that `mm-harness prepare` writes) the last prepare read from the slot runtime dir; `null` when that prepare found none.

## 0.26.0 - 2026-09-13

- Add the `{{placeholder}}` guard and renderer (`collectPlaceholderTokens`, `assertNoUnknownPlaceholders`, `renderTemplatePlaceholders`) and the readiness record contract (`sandbox.json`, `ReadinessRecord`), so a harness renders checklists and reports sandbox readiness with the same rules the control plane uses.
- Add the `EXECUTION_CHECKLIST_DOCUMENT` constant (`CHECKLIST.md`): the task-root execution checklist the task writer renders beside the generated `TASK.md` task document.
- Add an explicit native session ensure operation for retry-safe worker launch.
- Add explicit execution-node selection and native node ownership declarations for structured sessions.
- Add owned agent workspace catalog and read-only file/change RPC contracts, proposed tool details for approvals, durable prompt submission events, and explicit reasons for unavailable recovery.
- Add opt-in native runner session commands and structured events for conversation, tools, approvals, interruption, and resume, with process generations, bounded replay, and durable command outcomes across reconnects.
- Snapshot a runner transcript at recycle as an opaque archive pointer, and let History name that copy `transcript-archive`. Cursor and other non-jsonl runners stay unsupported.
- Allow a timed-out interactive handoff to extend monitoring by the configured timeout without a SIGNAL.json. `continue` is the action id; already-pending timeout notes still qualify.
- Expose account-scoped GitHub review observations and a shared guard against unnecessary repeat reviews.
- Include optional author and review title metadata in PR status and review intent contracts.
- Expose active PR-owning runs and slots alongside monitoring state without changing saved subscription lifecycles.
- Allow trigger rules to configure the polling interval of newly enrolled PR monitors independently of discovery.
- Add gateway GitHub account inventory and API resource/timestamp metadata for quota observations.
- Add persistent PR subscriptions, team trigger rules with saved source progress and Project/view filter bindings and durable notification/enrollment receipts, recipient-scoped push registration and automated review policies for slot/model/effort selection, live QA and saved reviewer sessions.
- Preserve the last actionable CI feedback fingerprint across gateway restarts for no-progress timeouts.
- Default Codex to GPT-6 Astra with high effort and support all six effort levels, including max and ultra.

## 0.25.0 - 2026-09-08

- feat(parking): cross-slot re-dispatch contracts for a freed gate park. `MachineParkRecord.rehome`
  (`MachineParkRehome`) records the slot a restore moved the run out of and the one it moved into,
  so a client can say "restoring into B, was A" and a repair path can tell which slot the record is
  homed to. `MachinePauseRestoreTarget` and `GateParkRestoreTargetView` gain `originalSlotId`
  alongside the Gateway-chosen `slotId`, and the shared gate-park reading gains a `rehoming` slot
  state with the label, summary line, and gate notice to match — each naming BOTH slots, because an
  operator told only the new one reads it as where the park was taken and one told only the old
  attaches to a pane the successor now owns. New eligibility codes: `ELIGIBLE_FREED_SLOT_REHOME`,
  `RESTORE_REHOME_SESSION_NOT_PORTABLE`, and `RESTORE_NO_REHOME_TARGET`.
- feat(runtime): device inventory contracts. `resource.device.inventory`
  (`DeviceInventoryParams`/`DeviceInventoryResult`) lists the devices a slot's machine has, as
  `DeviceInventoryEntry` records carrying the re-target `key` (`DeviceInventoryKey`), the
  `identity`, the device name, the tool's own `state`, and `configuredForSlots` — every slot that
  configures it, a list because two slots legitimately share one physical device.
  `DeviceInventorySource` says per tool (`DEVICE_INVENTORY_TOOLS`) whether it answered, and
  `DEVICE_INVENTORY_KEY_TOOL` / `DEVICE_INVENTORY_KEY_LISTS_EXISTENCE` / `deviceInventoryCovers` say
  which tool answers for which key and whether that tool enumerates what EXISTS or only what is
  currently connected — so a partial read is usable, silence is never read as absence, and an
  `adb_serial` is never refused, because `adb devices` lists live transports and booting the device
  is what the provider acquire does next. `DeviceInventoryRefusal` is the
  typed refusal for a target the machine does not have, naming the machine and the nearest known
  identities, and `ResourcePostureRejection` gains a matching `device-unknown` member.

- feat(runtime): contracts for opt-in host-pressure admission. `ProjectRuntimeCapabilitiesConfig`
  gains `hostPressureAdmission` (`ProjectHostPressureAdmissionConfig`: a `HostPressureAdmissionMode`
  from `HOST_PRESSURE_ADMISSION_MODES` — `off` | `refuse` | `queue` — plus optional
  `load1CriticalMultiplier`, `cpuCriticalPercent`, `memoryCriticalPercent`, `diskCriticalPercent`).
  Absent means `off`. `RuntimeCapabilityPressureConflict` gains `enforced?: false`, present only when
  the gate was not enforced: the acquire went through and the conflict is advisory, carried on the
  granted lease. On the dispatch side, `PressureAdmissionAdmitted` gains `enforced?: false` and
  `advisory` (`PressureAdmissionAdvisory`: the code, reason, and causes an enabled gate would have
  rejected with), and `PressureAdmissionControlState` gains `envOverride` for the
  `FARMSLOT_DISPATCH_PRESSURE_ADMISSION` value that wins over the durable state. `state: 'disabled'`
  is now the default posture rather than a kill-switch exception. `DispatchPressureAdmissionMode`
  (`off` | `refuse`, with `DISPATCH_PRESSURE_ADMISSION_MODES`) names the dispatch half of that
  vocabulary so clients stop re-hardcoding the literals. Unenforced pressure is a
  SEPARATE type: `RuntimeCapabilityPressureAdvisory` (`kind: 'host-pressure-advisory'`), which is
  deliberately not a member of `RuntimeCapabilityAcquireConflict`, so a client matching
  `kind === 'host-pressure'` cannot paint an admitted acquire as a block and the compiler refuses any
  code path that tries to return one as a refusal. It carries a required `observedAt` because it is
  pinned to a lease at acquire time and never refreshed. `RuntimeCapabilityLease.pressure` and
  `RuntimeCapabilityStatusResult.pressure` are now `RuntimeCapabilityLeasePressure`, the union of the
  two. The dispatch side's discriminant is the existing required `state: 'disabled'`, which every
  consumer already guards on.
- feat(runtime): resource claims carry a scope. `RuntimeCapabilityResourceClaim` gains `scope` (`slot` | `machine` | `fleet`, absent means `slot`), with `runtimeCapabilityClaimScope` and `widerRuntimeCapabilityClaimScope` as the only places the default and the symmetric widening are applied. A lease records the `machine` and the `claims` it was taken with, so arbitration across slots reads the snapshot instead of every foreign slot's catalog; a lease with no `claims` predates scopes and stays slot-scoped. `RuntimeCapabilityAcquireParams` gains `queueOnConflict`, deliberately separate from `queueOnPressure` because host pressure and claim contention drain differently. A queued lease carries `wait` (`RuntimeCapabilityScopedClaimWait`) with the blocking owner, which is usually on another slot; the acquire is refused with the new `scoped-wait` conflict naming the claim, the holder, the queued lease and the place in line. `RuntimeCapabilityStatusResult` gains `claimWaiters` (`RuntimeCapabilityClaimWaiter[]`), the fleet-wide queue derived on read from enqueue time, since the slot-filtered lease list cannot say how many runs are ahead. `RunResourcePostureState` gains `resourceWait` (`RunResourceWait`) so a run's durable place in line survives a reconnect; the Gateway derives it from the run's own lease on every read, so it clears itself the moment the reservation is completed. `RunResourceWait` carries a `phase` (`RunResourceWaitPhase`: `queued` behind a holder, or `granted` — the claim reserved for this run with no provider started yet, reported at position 0). Both are waits: a `granted` one that never clears is a claim held with nothing behind it, and reporting only the queued half is what made that invisible on every client.
- feat(posture): device-identity acquire parameters for runtime capability providers (ADR-054 item 3). `RUNTIME_CAPABILITY_TARGET_KEYS` names the five keys a provider may accept (`platform`, `udid`, `simulator`, `avd`, `adb_serial`), `RUNTIME_CAPABILITY_TARGET_VALUE_PATTERN` is the charset an identity must match because the value is substituted into a project hook command, and `runtimeCapabilityTargetFromParameters`/`formatRuntimeCapabilityTarget` let every client read and label the device a lease resolved to from one derivation. `RecipeRerunParams` gains `target` and `ResourcePostureCapabilityState` gains `target`. An identity may not start with a dash: `-x` passes a shell-safety check but is still an argument to whatever the provider hook runs. `RuntimeCapabilityAcquireParams` also gains `dependencyParameters`, so a caller reconciling a whole proof plan can say which device each dependency should be acquired with rather than letting the order it walks the plan decide.
- feat(parking): `MachineParkEligibilityCodes` gains `RUNNER_LIVENESS_PROBE_TIMEOUT` and `MACHINE_PAUSE_PREVIEW_STALE`, and `MachinePauseEligibility` gains an optional `details` (`MachinePauseEligibilityDetails`, currently `probeBudgetMs`) that `ResourcePostureRejection`'s `park-ineligible` variant passes through. The two codes name transient races — a liveness probe that ran out of budget, a preview digest that moved between preview and execute — that previously shared a code with genuine verdicts about the run, so a client or validation harness had to read the reason prose to tell them apart. `CompleteStepOutput.slotDisposition` also gains `release-deferred`, for the terminal-flow case where COMPLETE chooses the release but the engine performs it after the run publishes; it used to report `released` for a teardown that had not happened yet.

- feat(posture): `MachineParkRecord` gains `restoreEffects` (`MachineParkRestoreEffect[]`, with `MachineParkRestoreAction` = `verified` | `booted` | `stopped` | `skipped`), the lifecycle effects a restore actually performed per resource, emitted by the Gateway code path that performs them — the single function that runs a resource's boot, shutdown, or relaunch hook, which a capability acquire reaches too, and attributed to the restore that initiated it rather than to the slot it touched — and reset at the start of each attempt. A boot that succeeds leaves no error behind, so an absence of boot errors could never prove no boot happened; this states what was done instead of leaving it to be inferred. Absent on records written before restore recorded its effects.
- feat(runtime): `RuntimeCapabilityProviderConfig` gains optional `affectedResources` (`RuntimeCapabilityAffectedResource[]`, with `RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS` and `RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS`), which flows onto the catalog entry. A provider declares which slot resources it touches, whether the lease owns that resource or only rides on a slot-lifecycle one, and whether releasing it stops or retains the resource. Absent keeps the old derivation from resource-kind action refs, so no existing catalog changes meaning; an empty array is the distinct claim that the provider touches no watched resource. `MachineParkResource` gains `releaseEffect`, so a park manifest records which resources it will stop and which it deliberately leaves running for restore to verify instead of boot.
- feat(posture): `RunResourcePostureState` gains `gateChoiceSuppressedForGeneration`, the run generation a `machine.pause.restore` replay took ownership at when it re-presented a gate. Without it a run whose stored choice is `free-slot` re-parks itself the moment its gate comes back, before the operator ever sees it; the restored gate falls back to the framework default once and the choice stays available to make explicitly. Keyed on the generation rather than a bare flag so a suppression cannot outlive the gate it was set for.
- feat(slots): `SlotStatus` gains `headSha`, the commit the last fleet refresh saw HEAD on. A detached checkout reports `branch` as the literal `HEAD`, which identifies nothing, so the commit is what tells one detached slot from another. It is written by the fleet refresh, so it is absent on a cached row until the first refresh after a deploy; a park-freed slot simply scores stale until then, which is transient and self-healing.
- feat(slots): export `DETACHED_HEAD_BRANCH`, the literal `HEAD` that `git rev-parse --abbrev-ref` reports for a detached checkout. `isSlotIdleBranch` deliberately still calls a detached slot stale, because the predicate is shared with the unmerged-work release refusal and fleet health, where a detached HEAD can hold real unpushed commits; only dispatch scoring makes an exception, and only for a slot a park record proves is preserved.
- feat(posture): `MachineParkRecord` gains `slotDisposition` (`retained` | `freed`) and `slotFreedAt`, and `MachinePausePreviewRun` gains `slotDisposition`, so clients can tell a park that frees the run's slot from one that keeps it bound and can tell the intent apart from the release actually landing. `MachineParkRecord.preservedWorkspace` (`MachineParkWorkspace`) carries the branch and tip a freeing park detached, so clients can show what was preserved and restore can check it out again. `MachineParkEligibilityCodes` names the gate-park verdicts clients render: `ELIGIBLE_GATE_RELEASE_PAUSE`, `RUNNER_RELOAD_UNSUPPORTED`, `GATE_PARK_REQUIRES_RELEASE`, `WORKSPACE_NOT_PRESERVABLE`, `GATE_PARK_IN_FLIGHT`, and the restore verdicts `FREED_SLOT_RESTORE_REQUIRED`, `RESTORE_SLOT_TAKEN`, `RESTORE_WORKSPACE_UNAVAILABLE`, `RESTORE_RUNNER_RELOAD_FAILED`, and `RESTORE_GATE_REPLAYED`. Restoring a freed park adds `MachineParkRecord.slotReboundAt` (when the slot came back, as a fact rather than an intent) and `restoreRefusal` (`MachineParkRestoreRefusal`: the typed code and reason the last attempt refused, so a reconnecting client can still explain a gate that would not answer), `MachinePauseRestorePreviewRun.restoreTarget` (`MachinePauseRestoreTarget`: the ORIGINAL slot, its disposition, and whether it can take the run back right now — there is deliberately no alternative target, because cross-slot re-dispatch is a separate decision), and `RunResolveDecisionResult.gateParkRestore`, present only when answering the gate had to restore the run first, so a client can tell that apart from answering a live gate. `MachineParkRecord.restoreProgress` (`MachineParkRestoreProgress` over `MACHINE_PARK_RESTORE_STAGES` = `rebind` | `reattach` | `reacquire` | `reload`, with `machineParkRestoreComplete`) tracks what a restore still owes, written before each stage and completed after. It is deliberately independent of occupancy: a restore that re-bound the slot and booted its resources and then failed to get an acknowledged reload leaves an occupied slot and a running process, and reading those as progress is how a retry skipped the restore. `slotReboundAt` is now the occupancy fact and `slotFreedAt` survives until every stage lands. `MachineParkRecord.recoveryProof.acknowledgement.kind` widens from `'structured'` to `'structured' | 'adopted'`: `structured` is a relaunch the runner acknowledged, with a turn delivered and started, while `adopted` is a worker that was ALREADY running this run's persisted session when the restore reached it — proven by the live-binding check rather than by a prompt, and carrying no `turnToken`. **A client narrowing on `kind === 'structured'` stops recognizing an adopted proof**, so both kinds must be accepted wherever a restored worker counts as back. The single client reading of all of this is `gateParkView` / `liveGateParkView` with `gateParkStateLabel`, `gateParkSummaryLine`, and `gateParkGateNotice`: it turns a run plus its park record into the slot state (`retained` | `freeing` | `freed` | `restoring` | `settled`), the freed slot, the preserved branch and tip, the restore stages still owed, the typed refusal, and whether answering the gate restores the run first — with restore-target availability carried in from a Gateway verdict and reported as not known when nothing supplied one, never derived. `isSlotFreedByPark`, `needsGateParkRestore`, `isGateParkInFlightOrFreed`, and `hasLiveParkRecord` move here from the Gateway so clients read the exact predicates the Gateway acts on instead of approximations of them. A `partial` park is split into `partial-answerable` and `partial-needs-restore` off that same fence rather than lumped in with a park still landing: a partial has settled and will not finish, so telling the operator to wait is advice that cannot work, and a partial that detached nothing and left a live worker is answerable exactly where it stands. `GateParkGateNotice` carries `blocking` so no client re-derives that from `kind`, and `refusalSuperseded` so an `available` verdict is allowed to overtake a refusal from an earlier attempt instead of being outranked by it.
- feat(posture): add the shared post-resolution transition contract — `correlateResourcePostureTransition`, `resourcePostureTransitionBaseline`, `resourcePostureTransitions`, `isTerminalResourcePostureOutcome`, `RESOURCE_POSTURE_TERMINAL_OUTCOMES`, and `RESOURCE_POSTURE_TRANSITION_POLL_LIMIT`. `run.resolveDecision` returns before reconciliation finishes, so a client must tell the resulting transition apart from the one that was already there: correlate on id novelty, on recency measured Gateway-clock to Gateway-clock, and on gate choice only where the record carries one, preferring a record the Gateway attributed over one the client inferred. Terminal outcomes are an allowlist, so a new outcome is a wait until it is considered rather than silently terminal.
- feat(runtime): export `RUNTIME_CAPABILITY_PROOF_MODES` and `isRuntimeCapabilityProofMode` beside `RuntimeCapabilityProofMode`, so clients build option lists and validators from the protocol instead of retyping the union.
- feat(posture): add `runtime.capability.stopWarm` (`RuntimeCapabilityStopWarmParams`/`Result`) for stopping one provider that a released lease is still keeping warm. The result carries a typed outcome (`stopped`, `deferred`, `not-warm`, `failed`), the resulting observed provider state, the reason a stop was deferred, and any cleanup failure; observed state is never `stopped` unless the provider really stopped.
- feat(posture): add the ADR-054 run resource posture contract — `ResourcePosture` (`active`, `operator-wait`, `parked`, `terminal`), gate choices, dispatch `waitPolicy`, per-capability desired disposition versus observed provider state, policy source, transition outcomes, and the `runtime.posture.status|preview|apply` RPCs. Runtime capability providers gain per-posture `retention` and projects a `runtime_capabilities.posture` default; `runtime.capability.release` gains `keepWarm` so stopping a provider no longer requires `force`, which keeps its narrower meaning of bypassing the provenance guard. Backlog dispatch settings, queue items, `run.create`, and `Run` carry `waitPolicy`, `Run` carries `resourcePosture`, and `run.resolveDecision` takes a typed `resourcePosture` gate choice, which `buildRunResolveDecisionParams` now carries so every operator client sends it the same way. `observedStateForLease` moves here from the Gateway, so the Gateway and every client derive a provider's observed state from one function. `runtime.capability.acquire` gains `revalidateHealth`, which re-checks a lease the caller already holds and cleans up a dead provider before reuse, a posture transition can report the `failed` outcome when reconciliation could not run, and `RunResourcePostureState.recentTransitions` keeps a bounded operation-id history so replaying an earlier operation returns its stored result instead of re-executing. `resourcePostureRowStatus`, `resourcePostureCounts`, and `resourcePostureTransitionFailuresToShow` join `observedStateForLease` here so Command Center, Companion, and the CLI compare desired against observed state, bucket the retained/warm/stopped/failed counts, and de-duplicate transition failures with one implementation instead of three.
- feat(tmux): add `tmux.pasteText` (`TmuxPasteTextParams`) for atomic bracketed-paste delivery, and `TmuxPane.currentCommand` / `paneId` / `panePid` carrying tmux's `#{pane_current_command}`, `#{pane_id}`, and `#{pane_pid}` so callers can identify a pane and its process tree. `tmux.newWindow` now returns the created `paneId`, `windowIndex`, `windowName`, and `sessionName` instead of a bare ok.
- feat(run): add `run.sessionCommand` (`RunSessionCommandParams`/`RunSessionCommandResult`) for reopening an agent context's runner session, selected by exact `contextId` (with `role` as a fallback), and `AgentContext.runnerSessionCapturedAt` recording when that session identity was bound. `RunSessionCommandResult.rediscoveredTarget` marks a `tmuxTarget` recovered by scanning the slot's tmux session, `interrupt` carries the runner's registry-declared graceful exit so callers never hardcode runner-specific stop syntax, and `ownership` (`owned` | `transferred` | `unknown`) / `ownerRunId` / `paneId` report whether the requesting run still owns the slot and which exact pane holds the session.
- fix(run): allow recovery replays to replace a runner and compatible model without replacing the task or worktree.
- fix(run): version publication-review counting and let an operator replay an ambiguous retained handoff as an explicit fresh dispatch.
- feat(dispatch): identify ready slots with unowned live runners as `replaceableWarm`, allowing an explicit fresh dispatch while active-run workers remain protected.
- fix(run): add `RunMonitorState.budgetNudgeAttempts`, `RunMonitorBudgetUsageState.skippedOversizedRecords`, `RunMonitorBudgetUsageState.lastCumulative` (the reference reading for runners that restate session totals), `RunMonitorBudgetUsageState.discardNextRecord`, and `RunBudgetDeliveryState` on `RunMonitorState.budgetDelivery`, which supersedes the `budgetWarned` / `budgetNudgeSent` / `budgetNudgeAttempts` / `budgetFirstDeferredAt` flags (still read for migration). `baselineTurns`/`baselineTotalTokens` remain only as legacy fields migrated on restore. All are restored on monitor recovery.
- fix(agents): persist prompt-delivery boundaries and their source ref so restart recovery never guesses whether a destructive runner handoff began.
- feat(dispatch): `dispatch.candidates` may omit `project` to return every enabled slot, each tagged with `project`, and accepts `forceRefresh` to bypass the branch-refresh TTL.
- feat(execution-templates): catalog options may carry `sourceDomains`, `shadowedBy`, and `defaults`; `config.templateOptions` accepts `unfiltered` so a client can load one full project catalog and filter locally.
- fix(run): persist `RunMonitorState.lastStructuredProgressAt` so a gateway restart does not reset an idle runner's stuck clock.
- fix(run): `run.forceComplete` accepts optional `prNumber` so an operator can attach an already-opened PR when marking a failed run done.
- fix(run): `RunEngineState.operatorForceCompleted` marks an operator hatch so replay cannot treat it as ordinary done.
- fix(run): `run.forceComplete` returns advisory `effects` (same envelope as cancel) so a failed slot release is visible after the run is already `done`.

## 0.24.0 - 2026-08-21

- feat(pressure): add the gateway-owned pressure-admission kill switch contract: `PressureAdmissionControlState`, `dispatch.pressureAdmission.get/setEnabled`, and the admitted `state: 'disabled'` decision variant (MANUAL-000109).
- feat(pressure): add `historyFreshness` (live/restored + explicit staleness) to `resource.pressure.snapshot` machines so rehydrated history is usable immediately after a gateway restart (MANUAL-000109).
- feat(pressure): add the sustained-pressure dispatch admission contract with admission states, stable rejection codes, normalized sample evidence, attributed causes, preview identity (`PressureAdmissionReference`), and the principal-audited one-dispatch override; add `pressureAdmission` on dispatch preview/candidate results and `pressureOverride`/`pressureAdmissionRef` on run creation (MANUAL-000109).

## 0.23.0 - 2026-08-20

- feat(machine-pause): add typed machine-scoped pause, release, durable park, and restore contracts.

## 0.22.0 - 2026-08-20

- feat(resources): add bounded normalized pressure history, ownership-safe process inventory and attribution contracts, cleanup-impact preview metadata, plus the typed `resource.pressure.snapshot` RPC.
- perf(resources): add backward-compatible typed shared-poll provider hints and aggregate execution/fan-out/failure telemetry to resource-watch contracts.
- fix(runners): default standalone Grok runs to the available `grok-4.6` model.
- perf(resources): expose aggregate node watch pressure in the existing machine-metrics stream.
- fix(ci): carry full bot-comment fingerprints so edited findings cannot be hidden by preview truncation.
- fix(runs): share active-run and authoritative Co-Pilot terminal identity across gateway and clients.
- feat(copilot): configure persisted runtime runner, model, and gateway autostart policy through the shared protocol.
- feat(review): carry normalized per-step checklist timing on worker signals and review attempts.
- fix(review): carry a gateway-derived task identity so clients match active tasks across configured roots.

## 0.21.0 - 2026-08-14

- fix(runtime-capabilities): retain queued admission pressure in status results and document forced provenance cleanup.
- feat(runtime-capabilities): add typed catalog, proof-plan, provider provenance, durable lease, pressure conflict, lifecycle event, and list/acquire/status/release RPC contracts.
- fix(runners): default Cursor Agent runs to the installed `cursor-grok-4.6-high-fast` model.
- fix(git): let review clients request an exact frozen base/head diff instead of implicitly comparing against live `HEAD`.
- fix(review): identify worker signal attempts independently of machine clocks so retained reviewer recovery cannot consume an earlier attempt.
- feat(copilot): add the client-neutral singleton runtime lifecycle, checkout/workload/safety metadata, structured delivery, and runtime-update event contracts.
- fix(review): carry review transport failure reasons separately from review findings so clients do not present an unavailable reviewer as a clean zero-finding pass.

## 0.20.1 - 2026-08-11

- feat(monitor): `MonitorViolation.type` gains `budget`; monitor state persists warning, confirmed nudge delivery, warm-handoff outcome, and bounded usage-sampler integrity state (MANUAL-000096).

## 0.20.0 - 2026-08-10

- feat(backlog): allow pre-dispatch backlog updates to change the owning project.
- feat(transfer): remote e2e result carries HTTP `readChunkCount`/`transferMode` and production `artifactMirror` progress proof fields (MANUAL-000095 self-review).
- feat(fs): optional `mode` on `NodeFsWriteChunkParams` for private remote writes (MANUAL-000095 self-review).
- feat(transfer): diagnostics smoke `forceFail` + result `failed` for failed-state UI proof (MANUAL-000095 self-review).
- feat(transfer): cancel/list RPC, size-scaled idle timeout, aggregate file counts, diagnostics smoke rename, cancelled state (MANUAL-000095 follow-up).
- feat(transfer): chunked file-transfer contract — `FILE_TRANSFER_CHUNK_MAX_BYTES`, small-file threshold, idle timeout, `FileTransferProgress` event payload, `file.transfer.smoke` method, and `fs.readChunk` node params (MANUAL-000095).
- feat(review)!: `DEFAULT_REVIEW_SESSION_POLICY` is now `warm-per-reviewer` — after a worker fixes findings, the re-review resumes the reviewer session instead of rebuilding the review; first passes stay cold and no-reload runners fall back to cold.
- feat(runs): `LearningsDraftPayload` (`kind: 'learnings-draft'`) with antipattern drafts, teaching holds, and inbox receipt status; `ImprovementApplyResult.refused` gains `out-of-project` (MANUAL-000075).
- feat(execution-templates): `ExecutionTemplateOptions.filteredSources` reports sources dropped by the domain gate (`domain-restricted` + enabling domains) instead of hiding them (MANUAL-000076).
- feat(intelligence): add `truncated-tail` to `ImprovementApplyResult.refused` reasons (MANUAL-000104).
- feat(intelligence): `ImprovementApplyResult.refused` — per-file apply refusals (`stale-anchor` | `suspicious-shrink`) so clients can show why a card stayed pending (MANUAL-000098).
- fix(pairing): define one shared-code multi-address QR contract so one scan represents one revocable device authority.
- feat(auth)!: add principal and credential contracts plus caller summaries; require explicit principal authority for pairing codes and configured GitHub/Jira auto-dispatch webhook identities.
- feat(review): let each publication-review request explicitly continue or reset one same-run reviewer session per runner.
- feat(runs): add optional `ImprovementDiffPayload.analysisAttempts` so startup recovery can bound crash-loop retries of interrupted improvement analyses.
- feat(review): add repeat-review generation context, independent incremental/full scope, and static/full-live validation depth to run and dispatch contracts.
- feat(review): expose one shared review-chain projection with explicit reviewer-session resume, reset, and safe-fallback provenance.
- feat(review): distinguish per-generation retained-review usage from raw review-chain session totals.
- feat(agents): add the optional `reviewResultFile` path used for authoritative structured results by newly launched self-review and publication reviewers.
- feat(terminal): add the terminal image-attachment contract — chunked upload params, separate delivery result with an explicit `unsupported` status, size/MIME limits, and cleanup scopes.

## 0.19.0 - 2026-08-06

- fix(git): expose the current `HEAD` SHA in `git.status` so clients can invalidate committed diff caches after same-ahead rebases and rewritten commits
- fix(publication): bind review snapshots to explicit untracked file paths, Git modes, and blob identities, including empty files and dangling symlinks that produce no Git patch
- fix(publication): carry the exact reviewed diff identity and PR base through ready-gate packages so clients and publish policy can reject stale reviews
- feat(publication): ready-gate payload soft fields `behindMain`, `mergeConflicts`, `mergeConflictPaths`, and `branchFreshnessHint` for early branch-staleness chips (not a hard fail)
- fix(run): independent review state records when restart recovery explicitly owes a worker fix/re-review continuation, and reviewer contexts retain the loop that owns their launch snapshot
- fix(runs): expose structured publication-review launch rejections in ready-gate payloads and persisted publish-gate state alongside the recoverable gate description

## 0.18.0 - 2026-08-03

- feat(run): `failedRunCancelEffects` — the single filter every human-facing cancel caller uses to detect a partially applied cancel.
- feat(git): worktree-target branch-diff files carry a `committed` flag — committed-vs-purely-local is knowable per file.
- feat(git): `target: 'worktree'` on `git.diff` / `git.branchDiff` — diff the merge-base against the working tree (every branch change, committed or not).
- feat(work-graph): `isSchedulerAuthoritativeGraph` / `SCHEDULER_AUTHORITATIVE_GRAPH_STATUSES` — one definition of which graph statuses the scheduler acts on (`active` and `waiting`), shared by the scheduler and the planning-context projection so a `waiting` graph's required edges are never described as advisory.
- feat(roadmap): `RoadmapDeliveryRunRef.archivedOnly` marks families whose runs are all archived, so clients render historical evidence without offering navigation that dead-ends.
- feat(recipe): add the opt-in `ui.capture_surface` action for full-page and full-scroll-surface evidence while keeping `ui.screenshot` viewport-only.
- feat(visual-review): define portable source and self-contained feedback documents for hierarchical full-surface or explicit viewport captures, typed multi-path navigation edges, and normalized color-coded point and area annotations.

## 0.17.0 - 2026-08-03

- feat(roadmap): shared `RoadmapDeliveryProjection` contract (`unstarted|active|partial|delivered|inconsistent`) with per-backlog lineage, run-family and PR evidence, consistency findings, and a `summarizeRoadmapDelivery` aggregate for list badges.
- feat(roadmap): `PlanningContextProjection` with typed relation labels (`depends-on`, `blocks`, `supersedes`, `absorbs`, `composes-with`, `follow-up`, `parent-roadmap`, `promoted-sibling`), scheduler-authority flags, and a content snapshot hash.
- feat(roadmap): optional additive `delivery` on `roadmap.list` and `delivery`/`planningContext` on `roadmap.get`.
- feat(github): `parseGitHubPullUrl` — the single PR-URL parser, so clients render `repo#number` without re-parsing persisted run links.
- feat(backlog): typed `backlog.refine` / `backlog.refinementSession.get` RPC contracts and default refinement runner/model constants.
- feat(checklist): shared `enumerateChecklistCheckboxes` + `CHECKLIST_SKIP_SECTIONS` — the single definition of which markdown checkboxes are checklist steps.

## 0.16.0 - 2026-08-02

- **BREAKING:** Replace the unused `ui.gesture` vocabulary with typed `ui.swipe`, `ui.pan`, `ui.drag`, and `ui.long_press` actions, including snake-case `hold_ms`, strict duration/path/direction validation, and manifest-owned adapter-specific parameter limits before and after template resolution. Publish `@farmslot/protocol`, then `@farmslot/recipe-harness`, then `@farmslot/expo-recipe`.

## 0.15.0 - 2026-08-01

- **BREAKING:** Recipe artifact-package validation requires structured run totals and all four failure-cause counts in `summary.json`; publish `@farmslot/protocol` first, then `@farmslot/recipe-harness`, before updating CLI, agent-runtime, and Gateway consumers as one coordinated release.
- feat(recipe): publish fail-closed suite scope/result contracts and reconcile trace failure causes with run summaries.
- fix(protocol): declare the optional worker `needsSelfReview` signal already emitted by the agent runtime so remote update-branch review skips remain type-safe on clean builds.
- fix(agents): expose the canonical primary `worker` tmux session anchor separately from disposable role windows, and recognize legacy `review-fix[-N]` reviewer windows for lifecycle cleanup.
- fix(work-graph): persist scheduler authorization on nodes so historical reconciliation cannot suppress prerequisite-regression alarms for scheduled work.
- feat(backlog): add the typed `backlog.reconcileRun` repair action for existing run/backlog handoffs.
- fix(protocol): expose checklist-scoped terminal contract paths and persist each agent context's artifact scope for restart-safe independent review recovery.
- feat(protocol): `RunEngineState.flags.warmSessionReuse` for CI-watch chained follow-ups that hand off into a parent worker kept warm through finalize (MANUAL-000065).
- fix(runners): update the shared Grok default to the installed CLI's `grok-4.5` model so launches do not silently fall back from retired `grok-build`.
- feat(runners): export `DEFAULT_CODEX_MODEL` (`gpt-5.6-sol`), `DEFAULT_CODEX_EFFORT` / `DEFAULT_GROK_EFFORT` (`xhigh`), and bump the roadmap refinement default model to Sol so dispatch/UI/gateway share one catalog.
- `ProviderAccountsSnapshotParams.forceRefresh` — wait for a live probe instead of accepting the gateway's cached snapshot (additive; default stays cache-first).
- Export canonical roadmap project sentinels and shared concrete/unscoped predicates so clients and the gateway use the same scoping rules.
- Add the authenticated `gateway.ping` liveness contract for cheap client health checks.
- feat(protocol): `QueueItem` claim fields (`claimHolder`, `claimEpoch`, `claimExpiresAt`) and `QueueClaim` token type for exclusive dispatch-queue ownership (MANUAL-000053).
- `Run` declares `prState` and `mergedAt`. Work-graph `merged` edges gate on merge state read off the run, but `Run` declared no such field — the graph code cast the run to a shape that did not exist, so the condition read `undefined` and no `merged` edge could ever be satisfied.
- feat: provider subscription contracts and `providerAccounts.snapshot` RPC (per-machine runner seats: label, CodexBar/native identity/quota mirrors — never tokens or auth paths); optional `RunMetrics.providerAccountLabel` and dispatch `providerAccountLabel` for label-only attribution after bind/failover.
- **BREAKING:** `exec` accepts an `argv` array alongside `cmd`, and `fs.*` takes `{root, relPath}` instead of a pre-joined absolute path. Argv carries arguments as data rather than shell text, so no caller value is ever re-parsed by a shell; the split path lets the node confine every filesystem operation under a declared root and refuse `.git` server-side. Bounded remote artifact reads collapse `realpath`/`stat`/`readBase64` into one call with a byte ceiling.

## 0.14.0 - 2026-07-27

- **BREAKING:** carry optional execution-template descriptions, keep catalog options effective-only (removing unused `shadowedBy`), and let `config.templatePreview` identify an exact source-backed template

## 0.13.0 - 2026-07-26

- Add portable execution-template selection and provenance contracts.

## 0.12.0 - 2026-07-24

- Describe every Recipe v1 field for editor hover and completion help.
- **BREAKING:** Replace duplicated action-manifest lists with one strict keyed `actions` allowlist and direct copyable node examples.
- Publish the Action Manifest v1 JSON Schema for editor validation.
- Keep manifest examples, result cases, and transitions identical across runtime and JSON Schema validation.
- Reject retained traces whose node actions, intents, or artifact attribution no longer match the retained recipe and manifest.
- Reject explicit nulls and remove the ignored `requireSchemaRef` option.

## 0.11.1 - 2026-07-23

- Fix browser consumers by replacing Node-only recipe digest and parameter helpers.

## 0.11.0 - 2026-07-22

- **BREAKING:** Recipe v1 now exposes only actions and parameterized composable recipes. Root `paramsSchema`, static recipe calls, and exact digest-keyed dependency evidence replace the separate reusable graph type.
- Validate nested defaults/schema keywords and derive dependency artifact paths from canonical digests.

- feat: `DispatchCandidate.ineligibleReason` — optional dispatch-validation failure reason for candidate rows.

## 0.10.0 - 2026-07-19

- feat: add recipe provenance, execution-capability, exact-plan approval, and stable trust-failure contracts
- fix: bind recipe approvals to the project root, artifact destination, and effective run environment
- fix: reject parameter-templated flow references that cannot be represented in a static execution plan
- feat: `CICheck.status` and `PRStatus.checkSummary` gain `skipped` — watched-check surfaces distinguish path-skipped CI jobs from pending ones. `CiCheckSummary.skipped` is optional (absent in run outputs persisted before skipped tracking).
- feat: `SLOT_LIFECYCLE` — canonical `SlotLifecycle` value constants for runtime logic (companion to the type union; string literals drift silently)
- feat: `SlotReleaseParams.expectedRunId` — optional owner binding for slot release: when set, the teardown proceeds only while that run still holds the slot's claim, so a release initiated for one run can never destroy a rival run's fresh claim (additive; absent means the pre-existing unbound behavior)
- feat: `AgentContext.attemptStartedAt` — launch time of the current attempt/pass, so restart recovery can tell a current-attempt signal from a prior loop's (startedAt survives warm reuse; updatedAt is rewritten by startup reconciliation)
- feat: `TmuxWorkerAttentionReason` gains `'observability-degraded'` — surfaced when hook/statusline liveness lapses for an event-driven runner while the ADR-032 Phase 3A pane-retirement flag is on, so the operator is alerted before a nudge is attempted (additive; older readers ignore the new reason)
- feat: `ReviewSessionPolicy` (`'fresh-per-pass' | 'warm-per-reviewer'`), `REVIEW_SESSION_POLICIES`, and `DEFAULT_REVIEW_SESSION_POLICY` — reviewer session lifecycle across one run's review loops (MANUAL-000009), shared by the gateway and `@farmslot/slot-config`
- feat: `ReviewSummary.independentReviews[]` rows gain optional `source` and `runner` so gate-summary surfaces can render _Independent review (requested)_ and `runner: <id>` policy metadata (additive; older persisted summaries simply omit them); review-loop JSDoc comments use independent-review language
- feat: launch-plan attempt fields for MANUAL-000037 — `QueueItem.launchAttempt`, `Run.launchAttempt`, `RunCreateParams.launchAttempt`, and `BacklogLaunchCandidateProjection.attempt`: a monotonic per-candidate attempt so backlog run observations can tell a legitimate re-enqueue takeover from a stale echo of a superseded run
- feat: `BacklogItem.multiPr` (+ create/update inputs) — marks items whose acceptance criteria span multiple PRs so a finished run returns them to `ready` instead of auto-closing them; final closure stays the explicit `backlog.closeShipped` call
- feat: `contracts/bug-score.ts` — decision cores for the LLM grade / validity / batch stages of the bug pipeline, ported from `grade-bug.sh`, `validate-bug.sh`, and the `batch-triage.sh` GitHub post-filter: `normalizeLlmGrade` + `computeFinalScore` (LLM grade validation and the deterministic heuristic/LLM final-score merge), `normalizeBugValidation` (validity-check defaults), `parseLlmJson` (fence-stripping JSON parse), and `filterBatchIssues` (since/exclude-assigned filter), plus the `LlmGrade`/`FinalScore`/`BugValidation`/`LlmComplexity`/`FinalScoreSource` types and `LLM_COMPLEXITIES`/`FINAL_SCORE_SOURCES` constants. Companion to `contracts/bug-input.ts`; both back the new `farmslot bug` CLI command family
- `computeFinalScore` rounds the merged one-shot probability half-to-even to approximate the retired Python grader's `round(x, 2)`, but does not bit-match it on binary near-ties: `final.one_shot_probability` may differ by 0.01 from the old Python output on values like `0.015` (JS rounds to `0.02`, Python to `0.01`). Deliberate — bit-parity would need arbitrary-precision decimals for a cosmetic delta
- feat: `contracts/bug-input.ts` — `scoreKeyForGithub` / `scoreKeyForJira` expose the score-file key rules (`gh-<n>` / lowercased Jira key) that `deriveScoreKey` now delegates to, so the batch/skip-existing fast paths derive a key from a raw ref without duplicating the rules
- feat: slot helper RPCs — `Methods.SLOT_MONITOR`/`SLOT_SHOW`/`SLOT_SOFT_REFRESH`/`SLOT_REOPEN`/`SLOT_AUTO_REFRESH` (+ matching `SlotMethods` entries) and their params/results (`SlotMonitorParams`/`Result`, `SlotShowParams`, `SlotSoftRefreshParams`, `SlotReopenParams`, `SlotCommandResult` extending `ExecResult`, `SlotAutoRefreshParams`/`Result`) for the ported slot helper CLI verbs
- **BREAKING** feat: rename the branch-maintenance flow `merge-main` → `update-branch` in `FlowType`. Adds load-boundary migrations `normalizeFlowType` (`merge-main`→`update-branch`, `feature`→`dev`) and `normalizeCiActionId` (`dispatch-merge-main`→`dispatch-update-branch`), the `BranchUpdateStrategy` type + `BRANCH_UPDATE_STRATEGIES`/`isBranchUpdateStrategy`, and `Run.branchUpdateStrategy`/`RunCreateParams.branchUpdateStrategy`. `update-branch` is PR-bound; its worker report artifact is `report.md`

## 0.9.0 - 2026-07-13

- feat: `contracts/pr-recommendation.ts` (`computePRRecommendation`, `derivePRMergeState`, `isPassiveMergeWaitCandidate` moved from the gateway, now covering the bash pr-monitor rule set) and `contracts/bug-input.ts` (`BugInput`, `parseBugInput` for GitHub/Jira incl. ADF flattening + shared image-URL extraction, `validateBugScore`)
- feat: `contracts/runner-ids.ts` — canonical runner-id vocabulary (`DEFAULT_RUNNER`, `RUNNER_ALIASES`, `normalizeRunner`) moved from the gateway runner registry so slot-config template expansion shares it; the registry re-exports
- feat: `contracts/slot-selection.ts` — operator slot availability + selection core (`selectSlot` over the fleet snapshot — stale-refusing, with discriminated failure codes —, `slotUnavailableReason`, `explicitSlotBlocker`, `slotSelectionScore`, `cdpLive`/`isCdpLiveValue`), the TypeScript port of the `scripts/find-slot.sh` decision logic; `isCdpLiveValue` is shared with the gateway dispatch scorer
- feat: `backlog.closeShipped` method + `BacklogItem.shipped` provenance field
- feat: RPC response errors may carry `userAction` and `details`; `SlotStatus.missingFromPool` and `FleetStatus.stale` flag ghost slots and stale fleet snapshots

## 0.8.0 - 2026-07-12

- feat: add Recipe Protocol v1 passive UI observation fields to manifests, recipes, and schemas.
- feat: add reviewer context protocol types and exports for slot reviewer panes.
- feat: add tmux runtime recovery RPC contracts for reconciling and restoring worker sessions.
- feat: add `WorkGraphSchedulerTickParams.forceEnqueue` for operator manual-enqueue of a work-graph node even when its backlog item has autoDispatch disabled.
- feat: add `missing_required_resources` as a slot-picker reason when dispatch waits for a resource-capable slot.
- feat: add optional app/prepare-profile hints to dispatch candidate requests so resource-gated nudge rows match dispatch preview.
- refactor: remove the unused `slot.prepare.output` event (`SLOT_PREPARE_OUTPUT`) — raw prepare output rides `script.output`. Add `ARCHIVABLE_BACKLOG_STATUSES` as the shared source of truth for backlog archive gating, and backlog archive/delete/restore RPC types.
- docs: note `grok-4.5-fast-xhigh` as a Cursor Agent model example on `SlotStatus.model`.

## 0.7.6 - 2026-07-09

- feat: publish the canonical Recipe Protocol v1 JSON Schema (`schemas/recipe-v1.schema.json`, exported via `./schemas/*`) and validate a `recipe.$schema` URL contract in `validateRecipeDocument` (`RECIPE_PROTOCOL_SCHEMA_URL`, `recipeProtocolSchemaUrlForVersion`; `$schema` must match `schema_version` when present, or is required under opt-in `requireSchemaRef`). The published schema matches the validator (`schema_version`/`validate` required, `flows` allowed, `additionalProperties`)
- feat: `validateRecipeArtifactPackage` takes `resolvedRecipe` (the fully-composed `resolved-recipe.json`) and `runPassed`. For a passing run the composition must be proven: `resolvedRecipe`, when present, is validated in full and `recipe` is then checked envelope-only; otherwise `recipe` is validated in full — and because `uses` catalogs are not in the package, a `uses`/library composition with no `resolved-recipe.json` is rejected. `validateFlowCalls` gains `skipResolution` (skip `unresolved_call_ref` only; call-shape checks always run) and `externalCatalogsResolvable`. A failed run keeps `recipe` envelope-only and skips `resolvedRecipe`, so a graceful failure is not turned into a rejection

## 0.7.5 - 2026-07-08

- feat: export `DEFAULT_GATEWAY_TLS_PORT` (7778) — the shared default port the gateway serves `wss://` on when TLS is configured, so the gateway daemon and CLI reference one source of truth instead of duplicating the literal

## 0.7.4 - 2026-07-06

- Add `@farmslot/protocol/checklist-target` as the canonical checklist filename registry (worker, self-review, ci-fix) with signal derivation, nested-loop progress filtering, and UI progress label helpers; optional `ChecklistTargetRegistry` supports dynamic overrides.

## 0.7.3 - 2026-07-06
