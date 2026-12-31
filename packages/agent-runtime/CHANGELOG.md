# Changelog

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.58.0 - 2027-01-01

- An interactive `dev` run that a lead settles no longer needs report, recipe or acceptance files before `mark complete`.
- Describe a queued message's files on its receipt until it is submitted, and serve staged files back to the session's owner in pieces.
- Native hosts record an `evalCapsuleVersion`, and `metadata()` reports the running host's build, that version and whether a host waiting to refresh can still run native eval trials.
- A worker launch or resume can name the eval capsule version it needs. A host on another version refuses it with `NATIVE_HOST_VERSION_SKEW`, and the reply names the host that served it.
- Report the PRs a chat opened with `gh pr create` and the start of its last message, so the gateway can link and relay them.
- Tell child agents to report with `farmslot chat send --parent`.
- The native host restarts after an unconfirmed cleanup when a retained session journal is larger than 512 MiB. Recovery, orphan cleanup and `readJournal` now stream journals instead of failing with `ERR_STRING_TOO_LONG`.
- Native host cleanup repeats one timed-out process census per process tree, and the wait for a host stop allows 5 more seconds for the host and for each runner.
- The native host and its sessions survive any number of slow or timed-out process censuses. The census backs off to at most 30 seconds while `ps` is slow and logs the degradation to `host.log`. A `ps` that reports an error still stops the host; host exit and shutdown cleanup still confirm every descendant stopped.
- A standalone session cut off mid-turn by a host stop says a message resumes it in place once its old process is confirmed stopped, instead of asking for a manual process check.
- A native session records when its host stopped under it, until it is resumed. Review terminals no longer start the tmux server inside a checkout.
- Freeing a slot's simulator also stops the `xcodebuild` test runner that an agent-device daemon detaches when it exits, including one whose daemon is already gone. The simulator is reported held, not free, when that runner survives SIGTERM or cannot be verified.
- Task initialization copies and hashes a task's retained tooling with overlapping reads, and reads each file once instead of twice. Recorded digests are unchanged.
- Add `verifyTaskExecutionProvenanceAsync`, the same verification with overlapping reads, and `checkTaskExecutionReceipt`, which checks a receipt and its pin allocation without reading the pinned files.
- `repinTask` now returns a promise; callers must await it for the new receipt.

## 0.57.0 - 2026-12-29

- Name the Antigravity account from its token file when the login did not change during the probe.
- Read the banked limit resets of a Codex account, with expiry on request.
- Add an optional `account.useReset` runner operation, implemented for Codex: it checks the login, spends one reset under an idempotency key, then reads the limits again.
- Report a native chat's quota under its own login, and refuse a guarded message once a newer one was sent.
- Watch only the directories session observation reads, instead of everything under the native session root.
- Poll every 5 seconds, with one warning, when Linux has no file watchers left. Co-Pilot no longer reports its source as unavailable.
- Native conversations open with a small tail window that never cuts an answer still streaming, and replay missed events by byte budget instead of a 128-event cap.
- Blind review trials run Claude without the operator's own `~/.claude/CLAUDE.md`, rules and settings. The login, the checkout's `CLAUDE.md` and the read guard stay.
- Share the reading of a recorded no-rerun decision (`scripts/no-rerun-decision.cjs`), so the gateway accepts exactly the decisions the task artifact check accepts.
- Task init can leave the shared diff-scope review rule out of `TASK.md`, for blind review trials that follow only their own checklist.
- Pi, Claude and Codex workers of a blind review trial load no skills from the operator's home or the checkout.

## 0.56.0 - 2026-12-28

- A native session that starts or resumes while npm is replacing its runner waits up to 30 seconds for that to finish instead of failing. A retained reviewer keeps its conversation when the same runner version is reinstalled; a changed version still starts a fresh reviewer.
- Task receipts record `librarySources`: the source revision and uncommitted state of every pinned recipe library that has one.

## 0.55.0 - 2026-12-27

- Let a native chat take an attached checklist: its files live in the workspace under `.farmslot/session-task/<session>`, stay out of git, and the chat's next runner process can `mark` them.
- Stop passing the host's own `FARMSLOT_TASK_DIR` to chats that have no attached task.
- Add `scripts/agent-device-claims.mjs`: read `agent-device` claims, and stop a verified detached daemon that holds only one simulator.
- Antigravity account observations read `agy usage --json` when quota is requested, reporting Gemini and Claude/GPT 5h and weekly windows; `agy` is also found in `~/.local/bin` when it is not on `PATH`. Builds without `usage` report `quotaError: unsupported` and keep their login; a failed read reports `read-failed` so the last sample is kept.
- Native session create, ensure, list and read responses include `cwdGit`: the `owner/repo` of the cwd origin remote (SSH aliases, scp and HTTPS forms), or the main checkout folder name when there is no origin, plus the current branch or short SHA. Linked worktrees report their repository, never the worktree folder. Results are cached per directory, refresh in the background, and at most four directories are probed at once.
- Native hosts start blind eval workers inside their trial capsule: the runner runs under the capsule's `sandbox-exec` profile with an exact-name environment, and does not start if the capsule, its profile or the runner's login is missing.
- A blind native worker resumes only in its own capsule. It cannot continue as a chat or move to another checkout.
- Session lists show the subagents each session is running, from host memory, and update when one starts, finishes, fails or its session ends.
- Extract `SKILL.md` discovery into `skill-discovery.ts` with directory and file mtime caching, 200-character bounded description truncation, and `workspace` / `user` / `bundled` source attribution preserved across advertised command merges.
- A read-only Claude review of a blind eval trial keeps its review settings and also runs the trial's `/tmp` guard. Hooks in the operator's user settings run in that review too.
- The native host drain monitor accepts a keep policy for idle worker sessions and reports each session it resumes.
- A live session's journal is read once when the native host starts, instead of three times including the first chat read.
- Raw runner tool data that repeats the normalized tool input and output is no longer journaled, so ACP and Claude tool events stay within their size bound. Older journals stay readable.
- Streamed text, thinking and tool output share journal writes in batches of up to 16 KiB, targeting 32 ms between writes. A forced stop can lose the last batch.
- The context meter now uses the last parent request and its reported model window, not the turn's cumulative token count.
- Appending to a journal syncs its directory only when the journal is created.
- Add between-turn `native.session.switchProfile` with atomic Claude JSONL transcript bridging and `--allow-account-switch`, Codex `authOverlay` shadow-home parity (`CODEX_SQLITE_HOME` + symlinked shared dirs + private `auth.json` guard), `scope`/`failoverPriority` profile fields, and Codex `CODEX_LB_API_KEY`/`OPENAI_BASE_URL` unset cleanup.
- Resume a stopped Claude or Codex worker on another account profile of the same scope and privacy tier, keeping its conversation and recording `account.switched` with the cost so far.
- Keep Farmslot-created profile directories at `0700` and the files directly in them at `0600`, and accept an optional Codex `authOverlay` on registration.
- Add bounded zero-token Claude `get_usage` control probe with fail-open fallback to cached seat quota, parse `loginExpiresAt` into `authHealth`, and emit structured `quota.updated` events from live `rate_limit_event` frames.
- A no-recipe eval trial's terminal contract carries `acceptance.require: false`. `mark complete` then needs no `acceptance-status.json`, and `TASK.md` leaves out the recipe proof rules. A project's own `require: false` still waives nothing.
- Add the `org.observable-work.command-capture.v1` proof format to the Observable Work runtime (`proveWorkUnit`, `commandCaptureResolver`). It keeps deterministic manifests, content-addressed blobs and a run result that says it was recorded by the capturing tool.
- Add `waitForWorkUnit`, which waits for a reply, a state or a later revision, driven by a directory watch, plus exit code 6 for a timeout.
- Follow the Observable Work unit of each live chat's worktree read-only, and report its progress on the session as it changes.
- Launch a chat with the short Observable Work rule when asked; a resumed chat keeps it.
- Add `@farmslot/agent-runtime/observable-work`, the vendor-neutral Observable Work Spec v1 runtime: one small `work.json` per attempt, written under a real file lock, with decisions, reader watermarks and three separate proof checks.
- Add `@farmslot/agent-runtime/observable-work/farmslot`, which projects `SIGNAL.json` and its checklist into a work unit and checks Farmslot evidence bundles.
- Observable Work units can name up to 20 plan steps in an optional `steps` list. Progress counts follow from it, and units with counts alone stay valid.
- The Observable Work rule given to chats now asks for named steps.
- Observable Work steps can carry a note, start and finish times, evidence and files. Units keep a log of their questions, and a proof can carry its commit, named checks, break-path counts and a review verdict. Existing units stay valid.
- Hosts answer `native.session.work.read` with a unit's detail, its evidence previews and a read-only view of the worktree's Git state. A proof turns stale when HEAD moves.
- Codex account probes can read live per-seat quota with `account/rateLimits/read` over the same app-server connection, merging any `account/rateLimits/updated` received during the probe.
- Claude native sessions record `rate_limit_event` quota per profile directory, and Claude profile observations report it.
- Add internal `native.session.commandStatus` routing in `routeNativeSession` for exact per-command receipt lookups across local and remote execution nodes.
- Sessions report whether they were started with operator-given environment values (`customEnvironment`), never the values themselves.
- A long-lived session no longer holds every prompt it was sent: once a command's input is spent and it leaves the 100-receipt window, its text and attachments are replaced by a digest that still answers idempotent retries. A 512 MiB active journal now replays with about 11 MiB of heap growth instead of running out of memory.
- Session snapshots report `journalBytes`, `startedAt` (journal `stat`, never a read) and `turnCount`.
- Add `@farmslot/agent-runtime/build-provenance` to read a build's `dist/.build-meta.json` (or the checkout HEAD when running from source).
- Native host metadata names the older runtime a host still runs while its refresh is pending.
- Restamping `dist/.build-meta.json` no longer changes the runtime build identity, so it never recycles idle hosts.
- Native sessions change model or effort between turns: the runner stops, and the conversation resumes on the new setting
- Restores the files of a turn from its checkpoints, after taking a safety checkpoint, without moving `HEAD`, the index or a branch
- Creates chats in their own Git worktree and branch, within a count and free disk limit
- Tells the runner which files were restored with the next message
- Support `branch` diff scope (`merge-base(<baseRef>, HEAD)` against working tree plus untracked files) in `nativeWorkspaceChanges` and `nativeWorkspaceDiff` with automatic base ref detection, strict `git check-ref-format` ref validation, and clean detached-HEAD/unborn-branch handling.
- `acceptance-ledger.cjs` exports `transferFailedCaseClaims` for failed QA case executions.
- Blind native workers get the `capture-helper` their trial preparation linked from the node service while it is still an executable file, and a broker socket in their own trial directory instead of the host's `/tmp` socket.
- Blind eval trials get one no-commit rule: replay guardrails and shared checklist steps no longer ask for a local commit, and completion accepts recipe evidence recorded on the uncommitted working tree. Other artifact-only replays still commit locally.
- Sandboxed blind native workers can use zsh heredocs: `TMPPREFIX` now points into the trial's private temp directory instead of the denied `/tmp/zsh`.
- Show the live cost of Pi sessions on LiteLLM as an estimate: Pi prices them from its own `models.json`, which can differ from what LiteLLM charges.
- A native session source recovers by itself when a change lands while it is re-arming. It stayed unavailable until another change, an explicit retry or the next 60-second check.
- Claude chats report their real cost. Claude counts cost and per-model usage over its whole process, and every turn added that running total again, so long chats showed many times what they spent and a false "Session too large" alert. Resumed chats count only what they add.
- Native Claude workers in a blind trial load the capsule's host `/tmp` guard as a `PreToolUse` hook, also when the operator's settings disable hooks.
- Stop passing Farmslot gateway and node credentials and farm secrets to runners started by standalone Chat sessions and account checks, as managed runs already do.
- Put the harness a machine pins with `MM_HARNESS_BIN` first on `PATH` for native workers, so a bare `mm-harness` is no longer a global install.
- Load the blind eval `/tmp` guard in native Pi workers, including ones with a harness profile.
- Auto-approve Claude `can_use_tool` prompts for autonomous managed workers (`approvalMode: undefined` with `approvalPolicy: 'never'` or `runsToolsUnasked`, recorded with `policy: 'worker-launch'`) while preserving `AskUserQuestion`, interactive `approvalMode: 'ask'`, ACP/OpenCode permission boundaries, and sandboxed producer approval prompts.
- Reopening a worker's chat no longer reads its whole journal: a 50 MB one opens in milliseconds.
- The first frame of a chat leaves out large raw runner fields that repeat a tool's input and output, 60% of its bytes in a tool-heavy one: 873,807 to 351,691 bytes for a 15,600-event session. `native.session.read` still returns them.
- Native sessions record the exact text Farmslot appended at launch (skills hint and Observable Work rule) in `instructions.systemPrompt`, and nothing when it appended none.
- Native sessions record which workspace file a symlinked instruction file such as `AGENTS.md` leads to.
- Remove the `claude-acp` native runner. Use `claude`, which keeps its own transport.
- A saved session whose runner this version no longer has says so and does not offer Resume. Its conversation stays readable.
- Closing a failed native session records when in `closedAt`, and a late start failure or a concurrent resume no longer undoes or overwrites the close.
- Closing a native session that is still starting no longer waits up to 30 seconds for its account check.
- An unattended run no longer ends as `blocked` when completion is refused only because its proof is stale: a recipe rerun after its proof row was marked, or a proof recorded at an older commit. The refusal still stands and names the mark or rerun that settles it. Missing, empty, mismatched, dirty or unreadable proof still ends the run.
- Marking a completion row again restates the claim over its rewritten `[PROOF:]` evidence, so that refusal can be cleared.
- Resume a native session whose process cleanup could not be confirmed (a failed `ps`, for example) as soon as its processes are gone, without restarting the native host.
- Evidence checks name an unreadable or altered blob by its digest and no longer print its absolute local path.
- `farmslot-agent ac list` shows each criterion's evidence class.
- Native hosts start eval capsule workers without `sandbox-exec` and refuse a launch that asks for it.
- Refuse partial `--stop-after-node` recipe attempts in `retained-recipe-attempt.cjs` (`recordRecipeAttemptSelection` / `selectRecipeAttempt`) and exclude them from `mark-checklist-step.cjs` completion selection hints.
- Each chat session reports Observable Work to its own root, so sessions that share a checkout no longer show each other's units. Standalone CLI calls and sessions started earlier keep the worktree's root.
- Hosts list a session's newest 20 units and read any of them, with its steps and proof.
- The Observable Work rule asks for a new unit per multi-step task in a long-running session, and none for quick questions.
- `farmslot-agent recipe-quality feedback` prints one summary line when the engine has accepted every registered worker AC. Shape rewrite hints stay in `artifacts/recipe-quality.json` and `--json`. An AC with a missing, weak, failed or absent engine verdict is listed, even when a recipe node is bound to it.
- Generated TASK.md no longer tells workers to rewrite and rerun a passing recipe to reach advisory shape thresholds.
- A passed `ci.local_check` no longer reads as out of date, and a no-change CI waiver is no longer refused, because a node transfer left untracked files under `.node-link-staging/`.
- Pinning a task input with read-only directories, such as a staged skills bundle, no longer fails with `EACCES` during cleanup when the pin store is on another volume.
- Pinning to a store on another volume keeps group and other exec bits under a private umask, so the pin still matches its recorded digest.
- Starting a task on macOS clones the installed CLI in one copy-on-write step and reuses its digest while the installation is unchanged: 0.75 s instead of 6.5 s for a 27,000-file installation. Other volumes and platforms keep the filtered copy.
- A long settled session whose saved summary is missing or outdated, as after a host stop, opens by reading only what its journal gained since its last checkpoint. An 805 MiB journal loads in 22 ms instead of 912 ms. A journal without a checkpoint is still read whole once.
- Open a closed session's conversation from the end of its journal instead of replaying the whole file, and find earlier history without reading up to it, so a 127 MB session opens and scrolls back in milliseconds without blocking the host.
- Keep a resumed session's usage totals from before the resume.
- `acceptance-ledger.cjs` now writes through the shared `@farmslot/recipe-runner` ledger writer, loaded on first write; read paths (`ac list`, `./mark`) still need only `@farmslot/protocol`.

## 0.54.0 - 2026-12-18

- A queued message waits while a Claude question raised by an async subagent is still open after its turn ends, and is delivered once the question is answered.
- Stop during an open Claude question ends the question with its turn, so the session goes idle and queued messages drain. A question the runner cancels is resolved at once.
- Inject `FARMSLOT_NATIVE_SESSION_ID` and `FARMSLOT_NATIVE_EXECUTION_NODE_ID` into every native runner process, and stop the supervisor from inheriting a session id from the process that started it.
- Populate cumulative `analytics` and standardized `liveUsage` on `NativeSessionInfo` across active session snapshots, `readSession`, and settled dormant journal summaries without adding per-delta journal writes.
- Support standalone session `env` overrides across native IPC decoding, host capability checks (`supportsSessionEnv`), and runner process startup (`applyStandaloneSessionEnv` with deduplicated `PATH` prepending while keeping runner/node directories and account profile isolation intact), recording only a SHA-256 `sessionEnvDigest` in durable journal context without persisting raw values.
- Serve `native.session.subagent.read`: project an Antigravity child `transcript.jsonl` or a Claude Code `subagents/agent-<id>.jsonl` into session events after verifying the file sits in the runner's transcript root for that child, and fall back to the parent journal's events for the subagent.
- Claude Code child transcripts resolve under the session's named profile config directory; a replaced profile falls back to the parent journal.
- Codex subagents, and Antigravity spawns that do not report their child conversation, read as the lifecycle and launch the parent recorded.
- Pinned workers read their subagents within the recorded lease, including released attempts.
- Pages stop at a row still being written, restart when the child transcript is replaced, and continue across long journals instead of refusing the read.
- Record the child agent id on synchronous Claude Code subagent tool results, so their transcripts can be opened.
- Auto-approve single-file reads of non-secret regular files inside `cwd` or persisted `safeReadRoots` in `ask` mode with audited `approval.resolved` events (`reason: 'safe-read-allowlist'`), while keeping directory searches, shell execution, writes, symlink escapes, `.npmrc`, and sensitive credential paths interactive and preserving `safeReadRoots` across stop/resume and host rehydration.
- Discover bundled skills in standalone native chat while keeping local skills first and read-only sessions isolated.
- Add optional `extensionNotification` hook to `AcpAdapterConfig` and fold Grok Build's `_x.ai/session/update` (`turn_completed`) tokens, exact USD cost (`costUsdTicks / 1e10`), and per-model usage into `turn.completed`; extend canonical Claude/OpenAI pricing tables with `claude-opus-5`, `claude-sonnet-5`, and `gpt-5.3-codex` while guarding `-fast` models from mispricing.
- Mark Farmslot native session state roots and task-pin stores with `.metadata_never_index` on macOS to prevent Spotlight indexing churn.
- Resolve relative chat paths on the session's node, under the cwd first and then under directories named in the conversation.
- Report a missing workspace file or folder as `NOT_FOUND` instead of a raw `lstat` error.
- Review diff-scope rule: a sensitive change the PR title or description states as its purpose without a covering ticket is now a minor question ("Link the ticket that covers <change>") instead of a blocker; silent dependency, CI and agent-config changes stay blockers.
- Missing or ambiguous scope is reported as "Scope unverified" with a plain ask, never a blocker by itself.
- Published scope findings name the ticket key, what it covers and which files fall outside it, without internal process terms such as "frozen", "authorization", "Trigger:" or "the task".
- Native host replies are collected as bytes and decoded once. Measuring the accumulated reply on every socket chunk made large `native.session.list` replies quadratic and blocked the gateway for about a second per call.
- `native.session.list` returns summary rows without the slash-command catalog or instruction metadata (read, inspect and subscribe still carry them), and a settled session's row is computed once and reused until the session changes, including sessions closed while the host runs.
- New standalone native sessions that omit `approvalMode` start in `bypass`. Explicit `ask`, resumed sessions and worker launches keep their approval policy.
- Resuming a session whose journal predates approval modes keeps `ask`, and a reserved `ensure` retried without `approvalMode` replays the recorded policy instead of failing.
- Add explicit native-host IPC protocol compatibility handshake (`protocolVersion` and `minSupportedProtocolVersion`) so non-breaking version, build-hash, or environment drift logs a structured warning and allows new launches immediately while preserving idle host refresh; reserve `NATIVE_HOST_VERSION_SKEW` refusals for declared breaking protocol incompatibilities or missing required capabilities.
- Add `NativeHostDrainMonitor` and queued-command upgrade safety checks in native host admission and refresh so stale native hosts retire cleanly once all live sessions are idle with no queued input, and annotate live sessions and host metadata with `hostUpdatePending` while runtime skew is active.
- Workspace reads now preview PDFs (32 MB cap) and return a bounded listing for directories instead of failing with "Select a regular file"; symlinks, special files and `.git` stay hidden.
- Chat folder links (`dir/`, `a/b`) resolve to workspace directories when no file of that path exists, so they open as a folder listing.
- Lower default Pi context media byte cap (`DEFAULT_MAX_IMAGE_BYTES`) to 1 MiB, add a safe default per-request image cap (`DEFAULT_MAX_IMAGES = 4`), and support provider-agnostic `FARMSLOT_PI_MAX_IMAGES` (`0` disables the default count cap) in `pi-media-cap.mjs` and `pi-bash-timeout.mjs`.
- Require reviewers to flag behavioral or production-code changes beyond the ticket's root cause as diff-scope blockers unless explicitly authorized by the ticket, and remind reviewers in the diff-scope packet footer that path scans cannot detect them.
- Adapt Claude, Codex, Pi, and ACP (Cursor) native session runners to emit live `turn.usage` / `turn.completed` counters and expose O(1) lease-scoped cumulative analytics on `NativeWorkerHistory.read`.
- Track asynchronous and synchronous subagent lifecycles, inherited parent models, live tool activity, and child transcript usage across ACP, Claude (`run_in_background`), Codex (`collabAgentToolCall`), and Pi native adapters, and roll up child transcripts in native journal usage extraction.
- Classify provider HTTP 413 / payload-too-large errors uniformly across all native runners (`pi`, `claude`, `codex`, ACP) in `appendSessionEvent`, surfacing standardized `context-too-large` error code and user action on session info and failed turn events.
- Annotate git-ignored files, directories, and nested children with `ignored: true` in `nativeWorkspaceList` via a single batched `git check-ignore --stdin -z` call while handling non-git directories cleanly.
- Run the turns an Antigravity session starts itself, such as a daemon schedule firing, like any other: they show as running, bypass approves their tools, and ask mode asks. Their permission requests were refused and their output dropped, so the session hung until someone wrote to it. A message sent meanwhile follows the turn, and a turn that goes silent ends as failed.
- Native Pi sessions sanitize control bytes and binary tool output before saving or sending tool results, including under the stock profile.
- Claude cost now uses Anthropic's rates: Opus 5.5 cache reads are $0.20 per million tokens and Sonnet 5.5's $0.10 (both were double), and cache writes stored for an hour, Claude Code's default, bill at twice the input rate instead of the 5-minute rate. A production Opus 5.5 review round recorded at $5.57 now prices at $4.30, close to the $4.36 Claude Code reported.
- Claude sessions declare native steer: a steered message is written to Claude's stdin and taken in at the next tool boundary, without interrupting the running tool call. Acceptance is Claude's replay of the message. A message that misses the turn runs as the next one and settles with it, and queued input waits for it. Steering a Claude turn, including one the session started itself, no longer interrupts it.
- Native session list rows report `turnStartedAt` while a turn runs, and `pendingRequestSince` and `queuedInputSince` for the oldest open request and queued input, so a supervisor can see a stuck session.
- Claude approval events journal why Claude Code asked (`decisionReason`, `decisionReasonType`), such as a `safetyCheck` prompt that Claude Code raises even under bypass.
- Track each steered message through replay, release the input queue when replay is missing, and report unavailable file changes for late turns without a checkpoint.
- Steering a Claude session now works while Claude runs a turn it started itself, for example after a background task or teammate message wakes it.
- Task init pins inputs into a `FARMSLOT_HOME` on another volume than the system temp directory instead of failing with `EXDEV`.
- Resolve the bundled `@farmslot/skills` directory only when bundled skill discovery runs, so importing the native runtime no longer requires `@farmslot/skills`; discovery on a host without it still fails with the module resolution error.
- Preserve parent assistant `text.delta` and `thinking.delta` coalescing across interleaved background subagent tool and approval events in `NativeConversationJournal`, and tag ACP subagent tool and permission events with `toolCallId` and `subagentId`.
- Extract shared `refreshAndRehydrateStaleHost` and `standaloneResumeKeepReason` helpers in `@farmslot/agent-runtime/native` so both remote drain monitors and gateway startup refreshes automatically warm the replacement host and re-hydrate idle resumable standalone/Co-Pilot sessions.
- Review required suppression pruning and documented dependency upgrades without treating them as automatic scope blockers.
- Disable OpenSSH `ControlMaster`, `ControlPersist`, and control sockets (`-S none`) in `farm-git.cjs` (`GIT_SSH_COMMAND`) so slot Git commands cannot spawn persistent mux daemons holding a slot checkout's `cwd` and blocking teardown even when explicit `core.sshCommand` options set `ControlPath`.
- fix(native): transition session state to `waiting` when `approval.requested` or `question.requested` is pending and restore `running` once all pending requests resolve
- Auto-approve runner tool approval requests in Claude and Codex native sessions running in `bypass` approval mode, journaling each grant as an automatic `approval.resolved` event with the command or tool name; questions still wait for a human and `ask` mode is unchanged.
- Continue standalone sessions, such as chats, on the next native host under the same ID: at once after a clean stop, on the next message after a crash, also after several.
- Add `NativeHostKeeper`, which starts a native host again after it went away and makes reads and open conversations wait for it.
- Replace a native host whose supervisor was killed alone, and one whose PID another process has taken since.
- Re-hydrate idle standalone native sessions onto the refreshed host after automatic drain-on-idle retirement, keep worker-managed and non-resumable sessions from being stopped by drain-on-idle, settle gracefully retired idle sessions as cleanly `closed` (rather than `failed`) during host reload, and clear/recognize retired host metadata so passive observers do not emit `host-identity-invalid` on clean retirement.
- Fix native host startup timeout and O(N^2) journal replay on large journals by streaming settled journals into dormant summaries on startup, writing summaries when sessions settle, replacing quadratic `processesAdded` tracking with linear map updates, and building replayed conversation projections once per journal instead of per entry.
- Start a native host again after a failed stop whose leftover processes only that stop had recorded.
- Keep a session resumable when its host is killed while a resume is failing, and let a message wait for a resume with other settings instead of starting a second runner.
- Replace a dead native host whose PID another process took while it was being watched.
- Native hosts keep only a bounded window of recent events per session in memory and read older history pages from the session journal, so a long session no longer grows host memory without limit.
- Settled sessions replayed for a read return to their dormant summary once more recent ones are read and nothing watches them.
- Session journals write the runner command catalog only when it changes, drop exited child processes from the recorded process list, and retain tool events at a bounded size.
- Closing a stopped failed session now closes it, keeping its error and failed close event, and a standalone session that was idle when its host crashed closes cleanly instead of being marked failed; a crashed worker stays failed for its run to handle.
- Older history pages seek through a per-journal event index instead of rescanning the journal, and host cleanup reads only each journal's last entry.
- Following a long dormant turn page by page now reads its journal about once: native hosts learn a seek index while pages are read (at most 512 checkpoints per journal, checked against the journal file's inode and size) instead of starting each page's scan at the start of the journal.
- Turn pages are read in one pass through the shared event page reader, which owns the 500 event and 2 MiB page limits.
- `readLastJournalInfoSync` and `readLastJournalInfoEntrySync` take `{ resolveCommands: true }` to also resolve a command catalog the latest info left out; by default they still read only the journal's last info entry.
- Export `isNativeHostVersionSkewError` from `@farmslot/agent-runtime/native/host-unavailable` so callers can distinguish deterministic pre-admission host runtime skew refusals from uncertain launches.
- Drain queued follow-ups in FIFO order before adding a new message to a running turn.
- Native workers, review terminals, review session reservation and review compaction now strip one shared secret list from `scripts/secret-env.cjs`, including `METAMASK_FARM_SRP` and `METAMASK_FARM_INFURA_PROJECT_ID`.
- A parent kept blocked by a blocked subtask now reports that subtask's own reason (`subtask <id>: <reason>`), even after a parent `start` cleared its previous reason.
- `mark N` on a step a blocked subtask owns now names the subtask's reason and its resume command (`./mark sub <id> <rows>`) instead of telling the worker to complete it.
- Later pages of a dormant native session (positive cursor) are read from the journal's seek index instead of replaying the whole journal.
- Terminal Pi workers now block re-reading an unchanged image past `FARMSLOT_PI_MAX_IMAGE_REREADS`, as native Pi does; the observability bundle ships the guard.
- Stop native Pi sessions from looping on images the context image cap dropped: the omitted-image note now warns against re-reading unchanged images, and a `read` of an unchanged image (the same file through any path, symlink or case variant) is blocked after `FARMSLOT_PI_MAX_IMAGE_REREADS` reads (default 3; a change on disk resets the count).
- Enforce Pi context media/frame caps (including multi-frame animated GIF/APNG/WebP frame counting, video block stripping/byte capping, and `FARMSLOT_PI_*_MAX_IMAGES` / `FARMSLOT_PI_MAX_IMAGE_BYTES`) and transient HTTP 429 exponential backoff (`FARMSLOT_PI_429_*`, honoring `Retry-After` and failing fast on permanent quota errors) inside native Pi RPC sessions via `scripts/pi-bash-timeout.mjs`.
- REVIEW-FIX.md and CI-FIX.md `ci.local_check` steps now run unscoped, with `FARMSLOT_CI_BASE_REF` unset, when a rebase has left the frozen base ref outside HEAD's history. The receipt keeps the frozen command and records the bypassed ref; a receipt recorded under the other scope is stale, and a passing unscoped receipt reports the command that ran.
- Resume stopped worker conversations in a separate chat without changing worker history.
- Continuing in Chat permanently ends warm resume and handoff for that worker, even after the chat closes.
- Preserve explicit empty-string session name clear requests through native RPC, IPC decoding, and session startup resolution so resuming an unavailable node never re-inherits a colliding alias.
- `./mark N` and `./mark sub start <id> --step N` no longer refuse while an earlier step is held open by a registered, unsettled child checklist, so a domain review can stay open past CI. A blocked child holds nothing open, and a sibling child that advances or completes keeps the parent blocked with the blocked child's reason. `mark complete` still refuses while any child is open, and a gap with no child still refuses.
- `./mark N` on a `blocked` signal re-stamps a stale proof claim in place and keeps the run blocked. Any other numbered mark on a blocked run now exits 1 and names `./mark start` bound with `--checklist` and `--signal` to the checklist it refused, instead of reopening the run. A step a blocked child owns names that child.
- Ordinary `branch-update.mjs execute` rebinds a previous run's published receipt to the current remote, so the next `push` after a fix commit no longer refuses `REMOTE_CHILD_CHANGED`.
- Ordinary `branch-update.mjs push` accepts an operator-directed `"mode"`: `fast-forward`, `merge` (merge commits may only bring in the publication base) or `new-branch` (refuses when the branch already exists on origin, including at the same commit). Each push is leased to the remote head it checked.
- On macOS, a review mark that ticks no row (`start`, `blocked` without `--mark-last`, or marking a recorded row again) no longer starts Python to identify its caller.
- Review marks read the calling shell's exact arguments (`/proc/<pid>/cmdline` on Linux, `KERN_PROCARGS2` on macOS) instead of `ps` output joined by spaces, so a persistent shell started with `--rcfile` or `--init-file` under a path with spaces is no longer read as a script shell and its separate marks are no longer refused as one command. On macOS the reader uses a Command Line Tools, Xcode or Homebrew `python3`, then any real `python3` on `PATH` (pyenv, asdf), never the `/usr/bin/python3` install stub. When exact arguments cannot be read, only the pace rule applies.
- `mark` on a review checklist (REVIEW.md, or a task whose contract is a `review`/`review-pr` flow) now refuses, before it ticks the box, a row from a command that already marked another row (a `for` loop or `&&` chain in one `sh -c` or script), and a row checked less than 2s after the previous reviewed row (parallel tool calls, a helper script, marks typed into one persistent shell). `mark complete` rejects a ledger whose receipts show either. Host CLIs, `farmslot-agent mark`, the completion-row shortcut and child-unit completion all pass the command through. Where process names are hidden, only the 2s rule applies. Worker checklists are unchanged.
- Review marks on one task, and child-unit writes to a review signal, hold a task lock until the mark exits, so parallel marks cannot both pass the checks or drop each other's receipt. A holder that exited is cleared; a live one is waited for up to 15s (`FARMSLOT_REVIEW_MARK_LOCK_WAIT_MS`).
- Allow `scripts/review-terminal.cjs` to perform an explicit cold relaunch (`action: "launch"` with a `resumeCommandId`) on a stopped retained review workspace when the prior attempt ended without a saved conversation, archiving prior launch/cancel markers under the new command id while preserving identity verification, cancel fencing, and attempt id.
- Review terminal secrets no longer appear in the process list at either launch boundary. The helper takes its input, environment included, on stdin instead of its argv, and `tmux new-session` gets no `-e` arguments. The launcher reads the environment from a private `0600` file and always deletes it, even when the file is malformed. It strips gateway and installer secrets, including any the tmux server environment carries.
- Align artifact-only comparison replay guardrails (`applyArtifactOnlyTaskPolicy`) with the evidence-provenance contract (`sourceDirty=false`) by instructing workers to commit locally with a Conventional Commit before final validation and evidence capture while still forbidding pushes and PR mutations.
- Transcript and native journal readers stream line by line, so accounting no longer fails with `Invalid string length` on transcripts larger than about 512 MB. Lines split on `\n` exactly as before, so CRLF rows and line counts are unchanged.
- `./mark N` on a completed task keeps the verdict: a step whose declared proof is newer than its claim gets `remarkedAt` (shared `restateRecordedClaim`, also used by `farmslot task mark`), a deterministic step revalidates its receipt, and any other numbered mark is ignored. Only `mark complete` publishes a newer terminal signal.
- Antigravity sessions take steered and drained queued messages into the running turn while the parent waits on async subagents, without `session/cancel` and without stopping those subagents.
- A steer that reaches a turn Antigravity started itself waits in the queue instead of failing.
- Queued messages drained into a steer that the runner refuses return to the queue; a lost reply keeps them merged.
- Steering an interrupt-only runner while its async subagents run now queues the message instead of interrupting the turn and cancelling them.
- A malformed ACP completion no longer reports the prompt as accepted.
- Support stopped read-only review-workspace lease transfers (`native.worker.transfer` with `previousFilesystemPolicy`) to sibling task directories in the same workspace checkout while verifying all non-filesystem launch settings against the saved launch digest and keeping the source checkout read-only.
- Read recent native turns without replaying earlier tool output. Keep queued messages and unconfirmed sends visible.
- Native session observation no longer waits for the account sample before going ready. Sessions publish first; the first sample runs right after and publishes `profiles` when it lands. Until then profile reads answer `NATIVE_PROFILES_UNAVAILABLE`.
- A session read no longer fails when an account sample lands mid-read, and session metadata changes no longer throw away a finished account sample.
- The native account sample probes active profiles at once (up to four at a time), so it takes about as long as the slowest probe instead of their sum. Profile status checks run alongside each other; adding, retiring and removing a profile still run alone.

## 0.53.0 - 2026-12-08

- Emit normalized `context.compacted` native session events across Claude (`system:compact_boundary` auto and interactive `/compact`), Codex (`item/completed` for `contextCompaction`, excluded from generic tool calls), Pi (`auto_compaction_end` and `compaction` during and between turns), and confirmed worker compaction (`compactWorkerSession`).
- Pass explicit `shell_environment_policy` config to native Codex read-only workspaces so tool shells retain non-secret workflow environment variables such as `FARMSLOT_SIGNAL_ATTEMPT_ID` even when a node configures `inherit = "core"`.
- Isolate native runner `--version` probes in `os.tmpdir()` with `dirname(process.execPath)` prepended to `PATH` and launch `#!/usr/bin/env node` runner entrypoints directly with `process.execPath` so target repository `.nvmrc` / `.tool-versions` shims cannot break runner startup while keeping project `PATH` intact for tool shells.

## 0.52.0 - 2026-12-07

- Allow strictly allowlisted per-session CLI routing environment overrides (`FARMSLOT_HOME`, `FARMSLOT_URL`) on native `ensure` requests so Co-Pilot launches target the local gateway without mutating gateway-wide `process.env`.
- Export `observeExistingNativeHost` from `@farmslot/agent-runtime/native` and add optional atomic `{ ifIdle: true }` guard to native session `close` so idle rollovers refuse to interrupt newly admitted turns or queued input (`NATIVE_SESSION_BUSY`).
- Pin the session opening prompt in `NativeConversationJournal` so reset snapshots retain `openingPrompt` after >400-event projection eviction (with zero wire overhead on short sessions), and discover root-level workspace instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `SOUL.md`) into `NativeSessionInfo.instructions.sources` at session start.
- Implement atomic in-place editing (`editQueuedCommand`) and FIFO coalescing steer-all (`steerAllQueuedCommands`) for queued native session follow-ups, preserving staged attachments, broadcasting live conversation receipt deltas, returning `ALREADY_CONSUMED`/`NOT_FOUND` conflict errors when already started or removed, and rolling back queued entries if interrupt fails.
- Populate bounded queued prompt previews (up to 4 KiB UTF-8 with `textTruncated`) and `attachmentCount` on standalone native session command receipts (`readSession` and `updateConversation`) strictly while actively queued and unsubmitted, omit them once submitted/completed/failed/cancelled, and keep passive `commandStatus` observations stripped of prompt text.
- Maintain cumulative `NativeSessionAnalyticsAccumulator` on `NativeConversationJournal` across 400-row projection evictions, seed analytics when hydrating mid-session journals, emit `analytics` on `NativeConversationReset`, and preserve optional `cacheWriteTokens` on Pi `turn.usage` events.
- Discover workspace and user `SKILL.md` skills and surface live runner-advertised slash commands across Claude (`initialize`/`system:init`), Pi (`get_commands`), and ACP (`available_commands_update`) onto `NativeSessionInfo.availableCommands`, with interactive Claude `/compact` boundary confirmation.
- Update `native.session.workspace.read` via `readWorkspaceFile` to preview raster images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.ico`, `.avif` up to 4 MiB, inline base64 up to 512 KiB and metadata-only above 512 KiB), return UTF-8 SVG metadata, and return lightweight metadata for audio/video files (`.wav`, `.mp3`, `.m4a`, `.ogg`, `.flac`, `.aac`, `.opus`, `.mp4`, `.webm`, `.mov`, `.m4v`) without sending large binaries over JSON-RPC.
- Wire `pi-farmslot-v1` harness profile into native `pi --mode rpc` launches by injecting `@farmslot/pi-extension` fail-closed, isolating ambient Pi extensions, and including the active harness profile in the worker launch digest.
- Support durable friendly session names on native session creation and `native.session.rename` in `NativeSessionManager`, IPC host/client, and `routeNativeSession` with active-session uniqueness checks.
- Support interrupt-backed `steer` on interruptible native runners without native mid-turn steer by durably queueing steered input ahead of ordinary queued messages and interrupting the running turn.
- Normalize ACP and non-identifier tool names in native session journal tool-usage reads to `_meta` tool names or canonical tool kinds (including late kinds on `tool.completed`) so per-invocation paths and shell commands do not bloat `toolCallsByName`.
- Strip `artifacts/recipe.json` `whenPresent` rules for `pr-complete` terminal contracts (both newly resolved and already-frozen) while preserving non-recipe rules such as review subtasks, and skip recipe-package completion refusals in `pr-complete` unless the task recorded a fresh task-local recipe run.
- Export `readWorkspaceFileHandle` from `native/workspace-files` so gateway external file previews share bounded text, SVG, image, audio, and video file reading.
- Add reverse byte-chunk `.journal` tail readers (`forEachJournalLineReverse`, `forEachJournalLineReverseSync`, `readJournalTailEntries`, `readJournalTailEvents`, `readLastJournalInfoSync`) exported from `@farmslot/agent-runtime/native` and use `readLastJournalInfoSync` during native supervisor cleanup to avoid full-file scans on multi-MB session journals.
- Decompose `packages/agent-runtime/src/native/manager.ts` into single-responsibility modules under `packages/agent-runtime/src/native/manager/` with a thin `NativeSessionManager` facade, preserving all public exports and runtime behavior.

## 0.51.8 - 2026-12-02

- Attach concise `tool.title` labels on Pi native `tool.started` and `tool.completed` events for file, command, and search tool calls.
- Stage chunked native chat attachments (`0600` private storage with hash-derived filenames and session-close cleanup) in `NativeSessionManager` and deliver multimodal content blocks/staged file references to Claude, Codex, Pi, and ACP runners.
- Forward streaming thinking deltas, bounded live tool output deltas, Pi inline edit/write diffs, and per-turn usage telemetry across native runner adapters (Pi, Claude, Codex, ACP) and the native conversation journal.
- Preserve structured JSON-RPC error codes/data in the ACP native adapter and structured provider error metadata in the Claude stream-json adapter on failed turns.
- Record a SHA-256 `runtimeEnvFingerprint` of inherited provider and macOS GUI-session environment variables in native `host.json` so idle supervisors recycle automatically when credentials or the Mach bootstrap session drift.

## 0.51.7 - 2026-11-30

- Depend on `@farmslot/adapter-sdk` 0.31.5, so consumers resolve one copy of `@farmslot/protocol` and `@farmslot/recipe-runner`.

## 0.51.6 - 2026-11-30

- Export `./task-init`, which the compiled gateway imports at runtime.

## 0.51.5 - 2026-11-29

- `mark sub start` serializes the shared `subtasks/index.json` registry, so reviewer lanes registering children in one task directory at once keep every unit. The lock is a directory beside `subtasks/` whose every step is one atomic rename or unlink, so a refused registration writes nothing and a `mark` killed at any point never leaves it held.
- `mark sub start --sha256 <hex>` refuses a source whose text, read once and rendered, has another digest.
- The child checklist is written after its registry entry and signal; the same start finishes a registration cut short before it.
- A declared `[PROOF:]` path written within the millisecond of its step's mark is current, not newer than the claim, so a child completion that ticks its last row and then its parent step passes completion.
- `artifact-check` binds the selected recipe attempt through the runner-recorded `summary.json` `sourceCommit`/`sourceDirty`, together with `product-provenance.json` from the same attempt. Any clone or worktree of the task's repository (sharing its root commit) is compared with the task's HEAD; a checkout of another repository named by `sourceRoot` is compared with its own HEAD. Source fields missing from either `summary.json` or `recipe-invocation.json`, or differing between them, are refused; attempts where both omit them keep the old behavior. An attempt recorded at a different commit, or with uncommitted tracked changes, is stale unless an explicit no-rerun decision is recorded. No hand-written clean-HEAD node is needed.

## 0.51.4 - 2026-11-29

- Add the Antigravity ACP native adapter, structured account probe (`session/list`), model confirmation, and workspace trust configuration for workers and Copilot sessions.
- Accept Cursor account status responses that report authentication and email at the top level.
- Fail fast in `check-task-artifact-contract.mjs` when selected recipe `product-provenance.json` records a `git_ref`/`sourceSha` that does not match `HEAD` without an explicit no-rerun decision, or when `pr-description.md` cites deterministic check counts that contradict the selected deterministic-check receipt log.
- Classify unauthenticated native runner startup/exit errors as `NativeRunnerAuthError` (`RUNNER_AUTH_REQUIRED`) with runner-registry login commands and persist startup error messages on session snapshots.
- Propagate portable `skillsSourceOverride` provenance from `templateProvenance` onto `executionTemplate` in `taskInit`.
- Freeze optional `debriefPromptFile` (fail-closed relative `.md`) and `debriefAskOnClean` frontmatter fields on execution-template snapshots.
- ACP sessions journal each turn's reported token usage and the latest context-window reading on `turn.completed`; the Antigravity tool-usage adapter splits those tokens and their Gemini reference cost per checklist step.
- Keep native session reads bounded as the command journal grows.
- Verifying a task's execution receipt refuses with `TASK_PIN_RELEASED` (exit 5) when run retention released its pin, naming the pin and the run when known, instead of a bare missing-file error; the task never falls back to other tooling (ADR-039 Amendment 12).
- Task init passes its attempt id to the receipt re-verify, so a replayed task whose pin was released names its run.
- Format check-task-artifact-contract script and tests with Prettier.

## 0.51.3 - 2026-11-27

- `mark` and `check-task-artifact-contract.mjs` warn on a learnings v1 file's issues (`LEARNINGS_V1_WARN`, with the format to fix it against) at every step mark and at completion, and never fail on them. New `scripts/learnings-check.mjs`.
- Freeze the optional post-run debrief setting when selecting an execution template.
- Pass the configured writable review round directory to the terminal review sandbox.
- A host start waits up to 50 s while its supervisor replays session journals, instead of a fixed 10 s, and waits for a supervisor already starting instead of spawning a duplicate.
- Native hosts archive settled sessions' journals out of startup replay on request (`archiveSessions`, declared `supportsSessionArchive`), and load a summary instead of replaying a settled session's unchanged journal at start, replaying it the first time something reads it (ADR-039 Amendment 11).
- The worker push budget test's timeout case now uses a 3000 ms budget, leaving room for shell, node and git startup before its pre-push hook, so it no longer fails on a loaded host.

## 0.51.2 - 2026-11-25

- Uses adapter-sdk 0.31.4 (recipe-runner 0.52.5), so mm-harness keeps one copy of each package.
- `withNativeHostRefreshPolicy` and `releasedSessionsPolicy` refresh a host under one launch's own policy, from a fresh census. Clients can limit idle stops to fenced hosts and a runner count. A launch to a host on another runtime is refused as skew before capability errors.

## 0.51.1 - 2026-11-25

- `requiredSkillPaths(config, selection)` lists every checkout-relative file a required-skill selection needs — each skill's declared files, then its review pack. Task init's freeze and the gateway's prepare-time `required_skills_present` check both resolve a skill's files through the same internal helper, so neither can require a file the other ignores.
- A native Claude reviewer no longer asks for tool approval on a sandboxed-tier run. The gateway refuses every reviewer approval, so the reviewer could not run its checklist marker or write its result, and the review was recorded unavailable. A reviewer launch now skips Claude's permission prompts, as ACP reviewers already grant their tools; the sandboxed tier no longer constrains Claude reviewers.
- `mark N` on a checklist's final row now completes the run when that row's instruction is `mark complete`. The marker runs the instructed `mark complete --mark-last` itself, with the same checks. Before, the tick left the signal running and the gateway waited for it forever. Marking the row again does the same, so a worker that already ticked it, or whose completion was refused, can finish.
- A node restart now refreshes an idle native host whose runtime code changed at the same package version. The host records a content hash of the installed agent-runtime build, and the node compares it with the version. A source deploy keeps the version, so an idle host used to keep running the old code until a manual refresh; a busy host keeps its sessions and refuses new admissions until a later restart refreshes it, as for a version change.
- A native host left on an older runtime no longer blocks launches while its live sessions are idle. A client with a refresh policy (`setRefreshPolicy`) stops such a host on a later launch or `refreshStaleHost()`, unless a session is busy or kept by the policy, which the version-skew error then names. The next host keeps the stopped sessions' journals for resume. New hosts fence admissions and input for that stop (`prepareUpgrade` with `idleRunners`). A client running older code than its checkout says to restart instead. `liveSessions()` lists a host's live sessions across owners.
- Confirm exited Codex workers only after their process owner verifies that the recorded processes and detached groups are gone.
- Closing a Codex native worker also ends the background processes it left in its own detached process groups, such as a dev server whose launcher exited, when the group is provably the same one the worker started. Before this, close either leaked them or, with stop confirmation, failed on a survivor nothing signaled.
- The review scope rule on new abstractions with one caller now says a parameter added to an existing function is not one.
- An operator note (`--task-note`) is rendered as `## Operator note` under the task document's title, and inserted into the execution checklist as a step in front of the template's completion row. It used to be concatenated onto the end of the document: in run 1b7b8662 that put a repin instruction on line 945 of a 947-line TASK.md, and the worker — following CHECKLIST.md, which never mentioned the note — did everything else and not the repin. The step goes before the completion row, not after it: every farm template ends with its `mark complete --mark-last` row, and a step after that one leaves two boxes open so `--mark-last` refuses, then ticks the note step itself once the worker clears the first — recording the note as done without it being done. The rows that shift are renumbered in their labels too, so what the worker reads matches what `mark N` targets, and the freeze runs on the final checklist text, after the rewrite. `insertUnderTitle` places a section under the title for both the note and the mode preamble, skipping a leading frontmatter fence that a regex anchored at `^#` silently missed on lightweight interactive templates. On a lightweight-interactive run the note stays a section only: an operator plan is rendered a second time into the task document, numbered independently from the same source list, so a step inserted into the plan would shift the checklist's numbers out from under the numbers the worker reads there.
- `mark complete` and the artifact-contract check are refused only by the completing checklist's own open child units. A unit registered on another checklist in the same task directory, such as a parallel or stopped reviewer's `REVIEW.<context>.md`, no longer blocks the worker (run 961d55d3). The check keys on the signal being completed; a completion into a custom `--signal` keeps the unscoped check.
- `mark sub <id> <rows>` marks several child rows in one call: one token, `n` or a comma list of `n` and `a-b` (`2,4-6`). `mark sub <id> complete --rows <rows>` ticks the named final rows and completes the unit in the same call. Every row is checked before anything is written; reversed ranges, duplicates, unknown rows and a second positional argument (`sub <id> 2 3`, which used to tick row 2 alone) are refused. Rows marked together share one timestamp.
- Test-only: the TASK.md worker push test allows the guarded push 30 s instead of 4 s before it counts as hung, so it no longer times out on a loaded macOS host. Runtime behaviour is unchanged.

## 0.50.6 - 2026-11-23

- Pin the Recipe Runner 0.52.2 cohort.
- `mark complete` refuses a task with engine proof attempts that nothing selects. An attempt is any directory under `artifacts/recipe-runs` holding an `evidence-manifest.json`, such as `<id>`, `attempts/<id>` or a deeper output path. If there's no `latest-valid-recipe-run.json`, the refusal lists the attempts, names any unreadable summaries, and, when a passing summary is found, prints the command that selects that attempt. If there's a selection but no regular-file `artifacts/recipe.json`, it names the recipe to copy. It never picks an attempt itself. Review and QA flows are exempt (QA keeps its own selection contract), and root `artifacts/evidence-manifest.json` declarations stay optional.
- Native Pi sessions (`pi --mode rpc`) load a small extension that gives a bash call with no timeout 600 seconds, the same default as tmux Pi workers; an explicit timeout is kept.
- Artifact-only comparison replays now rewrite a template's `git merge-base origin/<branch> HEAD` baseline to the recorded replay base. A standalone `git diff "$(…)"` becomes `git diff <base>`, or the working-tree `git diff` when no base is recorded, like the existing `main` rewrites. Pinned-start run 6562483b's fix-bug step diffed against the merge base with `main`, beside a guardrail forbidding `main` as the baseline.
- New `lintWorkerTemplateProofSelection`: a worker template that runs recipe proof must name the selected proof attempt (`artifacts/latest-valid-recipe-run.json`). Review and QA flows are exempt. `yarn quality:worker-templates` applies it to flow templates and to pack-owned execution-template checklists (`execution_templates.sources[].root.projectPath`, with `subpath`). A template with its own designed proof layout opts out by name: `<!-- proof-selection: exempt (<reason>) -->`.

## 0.50.5 - 2026-11-21

- Pin the Protocol 0.92.0 producer cohort.
- Native conversation streams reach viewers one update per frame: live delivery gathers events for 16 ms instead of 50 ms, so a stream emitting every 50 ms is no longer paired into 10 Hz updates. The 64 KB immediate flush, overflow and cursor behavior are unchanged.

## 0.50.4 - 2026-11-21

- New `scripts/litellm-endpoint.cjs` export: a digest identity for a LiteLLM base URL, never the URL itself.

## 0.50.3 - 2026-11-19

- Pin the structural inventory SDK cohort while retaining public protocol 0.91.0.

## 0.50.2 - 2026-11-19

- Claude ACP effort checks use the shared `CLAUDE_CLI_EFFORTS` list.
- Pin the qualified invocation-timing SDK cohort with exact package dependencies.

## 0.50.1 - 2026-11-19

- Pin the shared composed-evidence SDK dependency cohort for consistent viewer data.
- Claude Haiku 5.5 sessions are priced ($0.10 / $0.50 per million input / output tokens, with cache rates), so their receipts show cost.

## 0.50.0 - 2026-11-18

- Usage prices include GPT-6.2 Astra at $8 / $0.40 cached / $40 and GPT-6.2 Sol at $2 / $0.10 cached / $10, the published standard short-context rates. The GPT-6.1 Sol and GPT-6 Astra rows stay.
- The task handoff carries `reviewRulePack`, a static review's rule pack frozen with its digest.
- Allow a clean no-change exit when changed-file CI never ran. Failed or stale receipts still block.

## 0.49.0 - 2026-11-18

- `task init` accepts `referenceCheckouts`: read-only checkouts of other codebases the task is compared against, already resolved by the caller. They are listed in the task document under `Reference checkouts (read-only)` with the revision to cite, and frozen in `inputs/reference-checkouts.json`. An absent one is recorded with `present: false` and named as absent in the document: a comparison nobody can read is blocked, and silence would read as unchecked. An operator plan bypasses the shared document builder, so the same list is appended to it.
- A required review skill that declares a rule pack has the pack frozen with it. Task init refuses a missing or invalid pack, and two pack-declaring skills, instead of running the generic review. `reviewRuleLevel` reads the review level from the frozen set. `markUnselectedFamilies` turns each family a selection skips into an optional step, recorded with the existing `mark N --skip`: the selection must match the frozen pack and client, and each family the client review carries has exactly one step.
- Avoid transient lock-directory watch errors while refreshing idle native hosts.
- Refresh idle native hosts across runtime upgrades using a host-owned admission fence; keep busy or unconfirmed hosts readable and report version skew before new launches. Retained sessions remain intact, and unsupported launch errors name rejected fields without their values.
- A live host start that never became ready throws with the code `NATIVE_HOST_UNAVAILABLE`, beside the `NATIVE_SOURCE_UNAVAILABLE` a passive read already raises. Both are thrown before any request reaches a host, so a caller that waits for a restarting host can tell "nothing was sent" from "this may have been served" without matching on message text. The message is unchanged.
- Usage prices for GPT-5.4, GPT-5.5, and the GPT-5.6 family match OpenAI's published standard short-context rates, including cached input. GPT-5.6 Sol uses the promotional $4 / $20 rate.
- Artifact-only replay guardrails state that no replay base was recorded and point at the working tree, and the template's own `main`-relative comparison commands are rewritten to match, so no instruction names the baseline the guardrails forbid. `ArtifactOnlyReplay.base` is now optional.

## 0.48.8 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.
- The acceptance instruction says an AC awaiting review after recorded proof, and a review-mode AC, may reach the gate and still do not grant approval; a missing AC is incomplete, so run it, and only the authorized person records UNTESTABLE at the gate.
- Preserve durable evidence that a fresh native thread has never received input, clearing it before any runner write.
- A deploy now links `farmslot-agent` from the same snapshot as `farmslot` and removes any globally installed `@farmslot/*` package, so a worker that follows the engine's own instructions (`farmslot-agent task-init`, `farmslot-agent ac`) runs this revision instead of whatever npm installed globally. On one node that global copy was agent-runtime 0.4.0, predating every worker-side fix shipped since, which is how a worker reached mark behaviour the current wrapper refuses. A deploy fails loudly, rather than leaving a worker on a stale engine, if a global `@farmslot/*` package remains or either bin resolves outside the installed snapshot.
- Codex live spend prices `gpt-6.1-sol`, and bills input served from the prompt cache at OpenAI's cached-input rate for the GPT-6 models instead of the full input rate, which overstated cache-heavy sessions about tenfold.
- Preserve retained reviewer conversations across unrelated project command_env changes, including ASDF tool settings, while keeping runner, credential, execution-policy and native lease compatibility checks.

## 0.48.7 - 2026-11-17

- Align exact dependency pins with the JSON proof diagnostic release.

## 0.48.6 - 2026-11-17

- Align exact dependency pins with the implementation-isolated prepared-cache release.

## 0.48.5 - 2026-11-17

- Align exact dependency pins with the task-bound recipe evidence producer patch.

## 0.48.4 - 2026-11-16

- A native host source that fails to arm stays failed until its files change, instead of re-arming on every file event. A dead host left after a reboot made the gateway and node agent close and reopen their recursive watchers about 7 times a second. That host now fails as `host-identity-invalid` instead of a generic `arming-failed`.

- Align exact dependencies with the prepared-source-witness patch cohort.
- Session tool usage counts context compactions (Claude `compact_boundary`, Codex `compacted`, Grok `auto_compact_completed`, pi `compaction`) overall and per checklist step, and prices each step from recorded or static rates. Cursor and the native journal record none and say so. Codex `ContextCompaction` items are no longer counted as tool calls. A live reader takes appended transcript bytes and keeps only the open step in memory.

## 0.48.3 - 2026-11-16

- `mark start` tests the one status a finished run actually writes. `mark no-change` records status `complete` with a disposition rather than a status of its own, so the refusal also names that disposition, and a run that ended as no-change now says so instead of reporting a bare `complete`.
- TASK.md names when the first checklist mark is due: `mark start`, then `mark 1` as soon as step 1 is done and before any other work. A worker read the old line (`mark start` once when work begins, `mark N` after each step) as covering step 1 and explored for 230 tool calls without marking anything. The instruction has one source now, shared with the gateway, so the two cannot drift; the interactive-dev and ci-fix worker templates carry the same rule in their own wording. No other wording changed.

## 0.48.2 - 2026-11-15

- `@farmslot/agent-runtime/tool-usage` counts an agent session's tool calls from one normalized stream (name, issued and completed time). Per-runner adapters translate Pi, Claude, Codex, Grok and Cursor transcripts and native session journals into it, and one counter splits calls, tokens and wall time at the checklist marks. Calls are attributed to the step in which they were issued; Cursor transcripts record no times, so they report totals only.
- TASK.md no longer tells a worker to act before its first checklist step. The "Required skills" line still requires every frozen file to be read, but after marking step 1 and before the work each file governs, instead of before the first step; the recipe tooling block requires its quality reference as part of the step that writes a recipe. A worker that obeyed the old wording marked step 1 only after doing the reads. Commands, paths and operational constraints are unchanged.
- A checklist step can declare the evidence it claims with `[PROOF: artifacts/...]`. `./mark N` refuses the tick while that path is absent or empty, and `mark complete` refuses a checked step whose evidence is missing or was written after the claim; re-marking such a step restates the claim over repaired evidence. Steps without a declaration are unaffected.
- A refused `mark complete` on a run whose contract is marked unattended now ends the run with the refusal as its reason, instead of printing advice no operator will read.
- Checklist steps are claimed in order: `./mark N` is refused while an earlier step is unchecked, deterministic steps included, and registering a child unit on a step is refused the same way. A step whose title carries `[OPTIONAL: <when>]` may be skipped with `./mark N --skip "<reason>"`, which records the reason in the ledger and requires no declared proof. A step without that marker can never be skipped, and completion refuses a checklist with a gap or a skip the template never declared. The grant is the frozen contract: a marker a worker adds to its own checklist waives nothing. One step cannot carry both `[OPTIONAL:]` and `[DETERMINISTIC:]` — a step proven by a command receipt is not one the worker may declare inapplicable — and freezing such a template is refused with the step named (ADR-064 Amendment 7).
- A declared proof path is evidence only inside the task directory: one that resolves outside it through a symlink is refused, and a symlinked child does not count towards a declared directory. Completion inspects the declarations of the checklist that is completing, so a reviewer answers for its own checklist and not for the worker's: `check-task-artifact-contract.mjs` takes `--proof-checklist` and `--proof-signal` for the selection the terminal mark made, rather than re-deriving either.
- `./mark N --reason "<text>"` records that text as a `note` on the step's ledger event. The step stays done: only `--skip` waives it, and a skip's own `reason` is never overwritten, so a row skipped and later rechecked keeps why it was waived and gains what the recheck found. Before this the flag was accepted on a numbered step and silently discarded. `--reason` together with `--skip` is refused, an empty note is a usage error, and a re-mark replaces the note.
- A plain `mark complete` now checks that the checklist is complete, not only `mark complete --mark-last`. `mark no-change` keeps its documented early exit with later rows open. GLM evals 4cba5c2f and ee2a98b8 both completed with zero steps marked and were reported successful over an untouched checklist; the order rule could not catch it either, since it only reports steps left behind the last checked one.
- A refused completion ends an unattended run only when every step is marked, so the worker has nothing left to try. A premature complete, or one missing an artifact the worker can still write, is an ordinary refusal that leaves the signal alone — ending the run there sent it to review while the worker was still working.
- `mark start` no longer re-opens a run that finished. A start on a `complete` or `no-change` signal used to fall through and overwrite the record of a run parked at its human gate. A blocked run still resumes and keeps its checked boxes, and a re-dispatch clears the signal first.
- An unattended run ends on a refused completion even when the checklist that refuses is a role checklist. The gate also required `mode: autonomous`, which a role contract never carries — the gateway syncs it without one — so the stamp a role inherits could not be consulted. The stamp is now sufficient on its own: it is written only where the run declares `review: false`, which already says nobody attends.

## 0.48.1 - 2026-11-15

- Reduce default suite startup and fixture costs while retaining its cases, assertions and cleanup deadlines; stop an owned native host promptly when its home is removed.
- From a prebuilt CLI snapshot, the native client and supervisor start their host processes from source, as when they run from source themselves.
- Native host observation keeps its file watchers across source events and re-arms only when a watched directory appears, moves or is replaced. It no longer closes and recreates its recursive watchers on every event, a close that blocked the gateway for up to 3.7 s.
- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.48.0 - 2026-11-15

- Parse and validate a trial-owned execution-template snapshot without adding a catalog source.
- A refused `mark complete` in an autonomous run (every blind eval trial) now says no operator will review it: fix the refusal and mark complete again, or end the run with `mark blocked --reason "<the refusal>"`.
- Report early supervisor loss during native host startup and stop detached runner descendants after a host crash.
- Retain the saved transcript path reported by native workers so request settings can be attributed to their conversation.

## 0.47.0 - 2026-11-14

- Compose complete review scope and criteria from validated prior rows plus current updates, and expose fenced same-session context compaction for review continuation.

## 0.46.0 - 2026-11-13

- Keep remote task initialization on the gateway-shipped external template catalog while preserving source identity and digest checks.

## 0.45.13 - 2026-11-13

- Update shared adapter/runtime dependencies for unchanged-call plan reuse.

## 0.45.12 - 2026-11-13

- Keep native Claude turns in the foreground so workers and reviewers finish pending tool work before returning, including resumed turns.
- Keep worker branch-update SSH pushes alive during pre-push hooks and enforce the shared configurable push budget.
- Keep reviewer shell working-directory state in the task's private writable directory so source inspection commands complete under the review sandbox.
- Preserve literal text in child checklists, task preambles, and replay instructions.
- Read native launch identities and execution-template source provenance asynchronously for hosts that can await them, preserving gated process ownership and ordered source resolution.

## 0.45.11 - 2026-11-13

- Republish the 0.45.10 sources against adapter-sdk 0.27.4, and through it recipe-runner 0.46.14 so consumers load one copy of recipe-runner and adapter-sdk, including the CDP broker that honours `FARMSLOT_BLIND_BROKER_DIR`. Only the version and the dependency pins changed.

## 0.45.10 - 2026-11-12

- Allow catalog template selection before slot assignment while retaining platform compatibility checks when a platform is supplied.
- Republish against recipe-runner 0.46.13 so consumers load one copy of it, with the faster `status` on checkouts that hold many stale operation records.

## 0.45.9 - 2026-11-11

- Expose de-indented checklist step instructions while preserving mark step positions and completion behavior.
- Resume an explicitly retained review terminal with its saved conversation and original signal attempt while preserving prior launch receipts.
- Let static-review producers supply their enforced completion command without generic development marker or recipe guidance.
- Starting a native session reads only its own runner process, which is still held at its launch gate, instead of a census of every process on the host; the shared background census adds descendants once it starts.

## 0.45.8 - 2026-11-10

- Republish against recipe-runner 0.46.12 so consumers load one copy of it, with the fixed-element visibility fix.

## 0.45.7 - 2026-11-09

- Match raw ticket criteria to task-init definitions without changing stored criteria or derived proof identity.

- Align protocol 0.83.1 and its matching dependency set so legacy path tools keep JSON output clean with one protocol instance.

## 0.45.6 - 2026-11-09

- Republish against adapter-sdk 0.27.0 so installed consumers use one copy of each Farmslot dependency.

## 0.45.5 - 2026-11-09

- Use FarmPaths for instance storage and execution paths while retaining legacy locations.
- Use the shared reasoning default for new native coding sessions and validate supported effort levels before starting a turn.

## 0.45.4 - 2026-11-09

- `resolveWorkerTerminalContract(..., { scriptedCommand: true })` resolves a scripted-command contract (no acceptance ledger, recipe rules or project artifacts; the command result is the proof), and task init writes no `CHECKLIST.md` for it. New `isScriptedCommandContract` and `SCRIPTED_COMMAND_RESULT`.

## 0.45.3 - 2026-11-08

- Republish against protocol 0.82.2 and the current package set, so consumers load one copy of each Farmslot package.

## 0.45.2 - 2026-11-08

- Select, freeze and check the one required skill set: `selectRequiredSkills`, `freezeRequiredSkills`, `checkRequiredSkills`. Task init records it in `inputs/handoff.json` `requiredSkills` and lists its files in TASK.md.

## 0.45.1 - 2026-11-08

- Let a frozen proof-trial terminal contract record failed or missing measurements without inventing passing acceptance verdicts.

## 0.45.0 - 2026-11-08

- Show Farm workers advisory shape and registered-AC feedback before completion through task-local helpers, without changing standalone skill defaults.

## 0.44.1 - 2026-11-07

- Keep the native launch wrapper alive through an immediate startup abort so its child can stop with confirmed ownership and cleanup.

## 0.44.0 - 2026-11-07

- Support existing-login ACP agents with confirmed model and effort choices, audited Bypass approvals and structured tool diffs.

## 0.43.0 - 2026-11-07

- Publish bounded native conversation deltas from committed journals and observe durable metadata without polling or starting missing hosts.
- Expose the installed runtime release and its oldest supported peer for shared admission checks.

## 0.42.0 - 2026-11-06

- Support ask/bypass tool approvals on standalone native sessions and show non-Git workspaces without a Git error.
- Keep native cleanup and observation fences responsive with bounded asynchronous process checks and cached, chunked journal reads.
- Native process-tree cleanup/capture and observation fences/profile status now return Promises. Callers must await them and upgrade with the matching runtime readers.

## 0.41.0 - 2026-11-06

- Refuse CI fix pushes and completion when new commits touch files outside the PR's original scope, including renamed paths and edits later reverted.
- Scripted recovery checks reuse their disposable node's installed CLI and configuration while preserving task ownership and content verification.
- Validate ticket refreshes against the same task acceptance state during admission and updates.
- Regenerate task acceptance inputs for an explicit ticket scope refresh without replacing execution receipts.
- Allow Pi and OpenCode in managed read-only review workspaces through the shared host sandbox, with runner profile storage writable and project startup configuration excluded.

## 0.40.1 - 2026-11-05

- Reduce shared native process-tree censuses to once per second while preserving immediate launch, signal and cleanup ownership checks.
- Verify overlapping retained tooling trees in one traversal, preserving byte, mode and link integrity checks without repeated file reads.
- Restore engine execution and source-bound receipts for declared ci.local_check checklist steps.
- Allow operators to bind legacy project tasks in place, retaining their evidence and freezing a missing configured CI check for the normal checklist mark.

## 0.40.0 - 2026-11-04

- Persist standalone session requester attribution without changing execution ownership, and keep worker sessions behind their pinned controls.

## 0.39.29 - 2026-11-03

- Align published dependency pins with the coordinated protocol, recorded-evidence and duplicate-timestamp timeline fixes.

## 0.39.28 - 2026-11-02

- Publishes against `@farmslot/protocol` 0.74.10.
- A native worker launch can start its runner without the model's own question tool (`modelQuestions: 'off'`). Claude, Codex, Grok and OpenCode each get their own switch. Cursor has no switch, and Pi has no such tool. Steering and queued follow-ups don't use that tool, so they keep working. The setting is outside the launch digest, so saved native workers still resume (F321).

## 0.39.27 - 2026-11-02

- A Grok review cannot remove, rename or replace `sessions/`, `logs/` or `logs/unified.jsonl` in the Grok home, so it cannot move a link or a prepared directory into their place for a later Grok start to write through. The farm creates any of them that is missing before the review starts, and refuses to start when one is a link or the wrong type.

## 0.39.26 - 2026-11-02

- Align `@farmslot/adapter-sdk` 0.26.1.

## 0.39.25 - 2026-11-02

- Publishes against `@farmslot/protocol` 0.74.10.
- A Grok review no longer trusts its checkout, so Grok loads none of the checkout's hooks, agents, MCP or LSP servers, instructions or skills (ADR-057 Amendment 13).
  - The review preflight inspects the account from its home directory (from elsewhere, Grok lists none of the account's own hooks).
  - It refuses any enabled hook and any MCP or LSP server the account starts.
  - Without the `nonManagedHooks` pin, it also needs no plugins, only built-in agents and no notification commands.
  - It refuses an account whose `trusted_folders.toml` names the checkout or a parent, or whose folder trust is off; that is checked by inspecting a fresh folder that holds only an `AGENTS.md`.
  - Before, every review needed the pin, and Grok's deployment sync deletes it from an account without an organization policy.
- A Grok review may write only `sessions/`, `logs/` and the bytes of `auth.json.lock` in the Grok home, and no link can be made there. The rest is read-only, so one review cannot plant something for the next: hooks, config, policy and trust files, bundled and user agents, skills, memory, the model catalog cache, the stored login, the external sign-in command and shell startup files.
- A Grok terminal (tmux) review is refused, because Grok's terminal would stop at its folder-trust prompt; the runner definition declares this as `terminalReviewRefusal`.
- Native Grok sessions and account status also sign in through a home's external auth provider (`auth_provider_command`, the method Grok marks `_meta.external_provider`). They still never pick grok.com's interactive login.
- A native worker's environment is built in one place, `scripts/native-worker-env.cjs` (exported as `@farmslot/agent-runtime/scripts/native-worker-env.cjs`). That includes its single PATH rule: asdf's shims go ahead of the runner's own directory and of the host's PATH. The script also runs a command in that environment, so the gateway's launch preflight probes the Node the worker will run (F318).
- A native worker now resolves the project's pinned Node ahead of a Node in the runner's own directory, as tmux workers do. Before, a runner installed under another Node (mini's `claude` under asdf's nodejs 22.15.0) or bundling one (`cursor-agent`) put that Node first for the worker's tools.

## 0.39.24 - 2026-11-02

- Publishes against `@farmslot/protocol` 0.74.10.
- A run's reviewer contract carries no recipe rules. A reviewer shares its worker's task directory, so a blocked worker's `artifacts/recipe.json` made every reviewer's terminal mark require the worker's `recipe-coverage.md` and evidence manifest. The reviewer could not finish, and the gate review failed (F312).
- Pi and OpenCode run as native sessions and farm workers (ADR-057 Amendment 12). OpenCode runs through ACP (`opencode acp`) and asks before each tool at the sandboxed tier. Pi runs through its JSONL RPC mode (`pi --mode rpc`), which asks before no tool, as in its terminal. Profiles set Pi's agent directory or OpenCode's data home.

## 0.39.23 - 2026-11-02

- Publishes against `@farmslot/protocol` 0.74.10.
- Align `@farmslot/adapter-sdk` 0.26.0 (recipe-runner 0.46.3).
- A native session no longer fails when runner output carries U+2028 or U+2029 inside a JSON string: records split on LF only (Node's readline also split at those separators and broke the record into invalid JSON). Records sent to a runner escape both, so a runner that frames with readline keeps them too.

## 0.39.22 - 2026-11-02

- Publishes against `@farmslot/protocol` 0.74.10.
- `native.profile.add` refuses a runner's standard directory (the one a session without a profile uses: `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME` when set, else `~/.claude`, `~/.codex` or `~/.grok`; the home directory for Cursor) with "This is the node's own login; no profile is needed". The comparison expands `~/` and resolves symlinks. Each runner definition exposes the directory once as `account.standardDirectory` (ADR-057 Amendment 11).
- A failed profile sample (an unreadable `provider-accounts.json`, or a profile removed during the sample) no longer takes the node's native observation source down: sessions stay observable, observed profile reads fail with `NATIVE_PROFILES_UNAVAILABLE`, and the next 60 s sample recovers them.

## 0.39.21 - 2026-11-01

- Publishes against `@farmslot/protocol` 0.74.10.
- The native supervisor records its own and its host's start identity, and judges a previous supervisor, host or pending cleanup by it rather than by PID alone, so a PID reused after a reboot or PID wrap no longer blocks the host. A supervisor that does not start says why in `host.log`.

## 0.39.20 - 2026-11-01

- Publishes against `@farmslot/protocol` 0.74.10.
- Task retention takes an optional `pinSelection` hook. Once the inputs are copied into the task pin, the host can rebind its recorded selection (`inputs/recipe-binding.json` and the receipt's `bindingIdentity`) to the retained copies. A rerun of task init verifies the recorded pin first, then requires the same pinned selection. `retainedPathFor` and `retainedSourceFor` map between a retained source and its copy.

## 0.39.19 - 2026-11-01

- The native host checkpoints a session's Git working tree before and after each turn, as commits under `refs/farmslot/native/<sessionId>/` built in the session's own index (the worktree, its index, `HEAD` and branches are untouched), and appends `turn.changes` after the turn; a queued message is journaled after the previous turn's changes. Delivery waits for the checkpoints at most 3 s in all. A session keeps its last 100 checkpoints, and its refs are deleted at close, also after a failure or host restart. The node service answers `native.session.turn.diff` for a file a `turn.changes` event lists while its checkpoints are retained. Read-only reviewer sessions take no checkpoints.

## 0.39.18 - 2026-11-01

- The native host steers: `steer` (and `native.worker.steer` under the worker's lease) adds a message to the running turn when the adapter declares `capabilities.steer`, the session runs and no request is pending; otherwise it is an ordinary send. The intent is journaled first; a runner's error reply fails the command without a resend, while a lost reply (exit, timeout) stays unknown; and a steered command settles with its turn. Worker reads keep `steered` on receipts. Codex declares `steer` and uses `turn/steer`. A host started before the upgrade refuses the method as unknown.

## 0.39.17 - 2026-11-01

- Codex and ACP adapters send `plan.updated`: Codex `turn/plan/updated` and ACP `plan` updates as checklists, a completed Codex `plan` item as a proposal. They were dropped before. Codex threads start with its plan tool enabled (`tools.update_plan.enabled`), which the app-server otherwise leaves off.

## 0.39.16 - 2026-11-01

- The native host removes a queued message on request (`cancelCommand`, and `native.worker.cancelCommand` under the worker's lease), persisting it as failed, never submitted and `cancelled` before it replies. A message already submitted, unknown, settled or of another lease is refused. Sessions on this host report `capabilities.cancelQueued`; a host started before the upgrade refuses the request as an unknown method.

## 0.39.15 - 2026-10-31

- A native session supervisor stops its host and exits when its home directory is removed, instead of running on with its process census (`ps` about ten times a second). Tests and smokes that delete their temp home no longer leak native host stacks.

## 0.39.14 - 2026-10-31

- `repinTask` retains a task checkout's changed provider in a new pin, replaces the task's selection and receipt, and points the generated marker at the new CLI. The previous pin keeps the original receipt (ADR-068 Amendment 8).

## 0.39.13 - 2026-10-31

- A Codex command's `tool.command` is the command line it ran, without the shell Codex wraps every command in, so clients show "Run git status" instead of "Run /bin/zsh -lc 'git status'". `tool.input` keeps the command as Codex sent it.

## 0.39.12 - 2026-10-31

- Native Claude, Codex and ACP adapters set `tool.kind`, `tool.command` and `tool.paths` on tool calls, so clients can show what a tool ran or changed without runner names (ADR-057 Amendment 8).
- `approval.resolved` records the response the host delivered for that request (`response`: the decision or answers), so clients can show what was approved or answered. A resolution the host did not deliver carries none (ADR-057 Amendment 7).
- Re-selecting a retained recipe attempt also moves the task acceptance ledger to that attempt's claims, so the gate no longer shows another execution's verdicts.
- Task instructions say to mark complete with criteria awaiting human review, so the run gate can collect that review instead of the worker waiting for it.

## 0.39.11 - 2026-10-30

- Refuse completion of recipe-backed tasks without a selected passing attempt, before review and publication.

## 0.39.10 - 2026-10-30

- Keep loaded native history while a healthy source change refreshes the read; report real observation failures separately.

## 0.39.9 - 2026-10-29

- Observe native host journal commits and shared account status without replaying commands; preserve structured missing-session errors.
- Ship the acceptance-contract TypeScript declaration in the public package.
- Support acknowledged acceptance derivation and revision-bound proof destinations for PR completion.

## 0.39.8 - 2026-10-29

- Align protocol 0.74.0 and adapter-sdk 0.25.2 in packaged task tooling.

## 0.39.7 - 2026-10-28

- Wait for Codex review folder consent before completing terminal startup; provisional startup frames no longer bypass Open restricted.

## 0.39.6 - 2026-10-28

- PR completion keeps linked criteria as evidence and checks worker-derived requirements without waiting for review.

## 0.39.5 - 2026-10-28

- Cache native process metadata for up to a minute during passive polling while keeping fresh identity checks for cleanup and controls.

## 0.39.4 - 2026-10-28

- Reduce retained task-tooling copy overhead without changing authenticated bytes, modes or links.

## 0.39.3 - 2026-10-27

- Refuse worker completion when either evidence manifest names a missing media file, before changing the checklist or signal.

## 0.39.2 - 2026-10-26

- Remove the local CI-parity worker step and its completion receipt requirement.

## 0.39.1 - 2026-10-25

- Include the acceptance-contract declaration so typed consumers can resolve the exported helper.

## 0.39.0 - 2026-10-25

- Derive PR-completion acceptance through acknowledged checklist children and consume gateway-confirmed proof destinations without changing frozen task contracts.

## 0.38.3 - 2026-10-24

- Reject invalid evidence manifests during progress marks with field-level errors, before checklist or signal updates.

## 0.38.2 - 2026-10-23

- Run managed native reviewers without approval prompts while preserving their sandbox write scope and worker safety policy.

## 0.38.1 - 2026-10-23

- Keep native review sessions alive after oversized runner events. Compact recorded diagnostic payloads while preserving protocol control messages and schema-bound results.

## 0.38.0 - 2026-10-23

- Align with `@farmslot/protocol` 0.65.0.

- Include the shared approval policy in self-review and paired review instructions.
- Reuse validated passing deterministic receipts for unchanged commands and inputs.

## 0.37.2 - 2026-10-22

- Read-only reviewers skip repository settings and hooks at startup while retaining the user's account configuration.

## 0.37.1 - 2026-10-22

- Saved-session resume accepts large retained-thread replies separately from the bounded event journal.
- Align with `@farmslot/protocol` 0.63.0.

## 0.37.0 - 2026-10-21

- Align with `@farmslot/protocol` 0.61.0, `@farmslot/adapter-sdk` 0.25.1.
- The shared Diff scope rule keeps correctness checks on the delta for the delta-scoped COLD review that runs when a warm reviewer session can't continue.

## 0.36.0 - 2026-10-20

- Align with `@farmslot/protocol` 0.60.0 and `@farmslot/adapter-sdk` 0.25.0.

## 0.35.0 - 2026-10-19

- A slow process census no longer stops the native host. The observer census waits up to 30 seconds for `ps` before failing closed; it waited 5 seconds before. On a loaded macwork (load 305, about 2000 processes), one slow `ps` had stopped the host and every native session it ran, five times between 10-15 and 10-19. Cleanup and startup-recovery reads keep their 5-second timeout (ADR-057 Amendment 3).
- Align with `@farmslot/protocol` 0.59.0 and `@farmslot/adapter-sdk` 0.24.0.

## 0.34.0 - 2026-10-19

- `./mark N` on a complete or no-change signal reruns a declared deterministic step and refreshes its receipt for the current tree without touching the box or the signal. Before, it rewrote the signal to `running`; clearing a stale `ci.local_check` receipt after a late commit no longer reopens the run. `deterministicChecks.execute` returns whether the step declared a check.
- Align with `@farmslot/protocol` 0.58.0 and `@farmslot/adapter-sdk` 0.23.0.

## 0.33.0 - 2026-10-19

- Align with `@farmslot/adapter-sdk` 0.22.0.

## 0.32.0 - 2026-10-19

- Completion refuses a criterion with proof mode `review` when the terminal contract has no `publicationReview`, and the task document tells the worker to give criteria about the change itself proof mode `review` (ADR-062 Amendment 18).
- Align with `@farmslot/protocol` 0.57.0 and `@farmslot/adapter-sdk` 0.21.0.

## 0.31.0 - 2026-10-19

- The task artifact contract check treats a `.webp` still in `evidence-manifest.json` as evidence media, so a missing one is reported.
- Align with `@farmslot/protocol` 0.56.0 and `@farmslot/adapter-sdk` 0.20.0.

## 0.30.0 - 2026-10-19

- Align with `@farmslot/adapter-sdk` 0.19.0.
- A runner event line over 1 MiB no longer stops the runner. The recorded copy keeps only the size of each base64 payload (an image or document the runner read), and only an event still over 1 MiB after that stops the runner, as `Native runner event exceeds 1 MiB` rather than `Native runner emitted invalid JSON`. Claude Code puts a Read image in its line twice, so any image over about 390 KB stopped native reviewers (TAT-4146 run 70bf7864, TAT-4145 run 8cff6e80).
- Native host startup recovers a host that was stopped while one of its sessions was still running and whose cleanup could not confirm the stop, for example after a `ps` census timeout. Recovery checks that the session's runner and recorded descendants are gone, and the new host marks the session failed. Before, that session's journal blocked every later host start.

## 0.29.5 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.5.

## 0.29.4 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.4.

## 0.29.3 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.3.

## 0.29.2 - 2026-10-18

- A QA task's acceptance ledger merges its case executions by criterion instead of keeping only the last case: a passing execution replaces the rows it proves and leaves the others, and each row names its case execution. The evidence review completion check binds each row to its own case package. Needs gateway 0.24.0 or later; deploy it first.
- Moves to `@farmslot/protocol` 0.55.0 and `@farmslot/adapter-sdk` 0.18.2.

## 0.29.1 - 2026-10-17

- Align with `@farmslot/adapter-sdk` 0.18.1 and `@farmslot/recipe-runner` 0.39.1 (network capture summaries redact credential-like path segments).

## 0.29.0 - 2026-10-17

- Native Claude and Codex adapters advertise and constrain the repair applicability result contract; the evidence review terminal check accepts a repair's retained rows only from the engine selection.
- Retain hosted task tooling under the expanded machine home, so a `~/` FARMSLOT_HOME no longer places task pins inside the product checkout.

## 0.28.0 - 2026-10-16

- Accept qualified parent proof references during PR-follow-up closeout while preserving explicit fresh-proof requirements.

## 0.27.0 - 2026-10-16

- Capture validated native review results on the completed command without treating streamed text as proof.

## 0.26.0 - 2026-10-16

- Produce hosted and authored tasks with retained node tooling, replay policy, metadata and independently retained workspace dependencies.
- Retain hoisted packages' workspace-provided peers without relaxing missing ordinary dependency checks.

## 0.25.4 - 2026-10-16

- Consume the recipe-runner 0.38.1 still-filename fix throughout the worker dependency set.

## 0.25.3 - 2026-10-16

- Align the worker dependency set with Protocol 0.50.0 and the qualified one-tap visual review readers.

## 0.25.2 - 2026-10-16

- Align the worker dependency set with Protocol 0.49.0 person-device sessions.

## 0.25.1 - 2026-10-15

- Preserve retained input directory names so installed dependency lookup keeps its original layout.

## 0.25.0 - 2026-10-15

- Retain task tooling and selected inputs with shared byte verification and frozen task callbacks.

## 0.24.0 - 2026-10-15

- Preserve native host census provenance after process exit and reconcile stopped hosts from retained kernel parent evidence without deleting journals or relaxing process-safety checks.
- Support explicit operator wait and resume marks without settling the worker or changing its checklist.

## 0.23.3 - 2026-10-15

- Align the published dependency set with the plain runtime and action contract names.

## 0.23.2 - 2026-10-15

- Disable native startup hooks for source-read-only workers before session initialization; keep ordinary conversation settings and source cleanup checks intact.
- Align the published dependency set with protocol 0.47.0 initial resource proof modes.

## 0.23.1 - 2026-10-15

- Inspect review account hook policy before task preparation, and isolate named Grok profiles from ambient home hooks and plugins while retaining same-account session resume.

## 0.23.0 - 2026-10-15

- Keep source and review diff identities stable across user Git settings; disable external diff and text conversion.
- Recover a stopped native host whose first process census failed before any session started, preserving the unmatched marker in quarantine and retaining all journals.

## 0.22.4 - 2026-10-15

- Align the installed dependency closure with protocol 0.45.0 and retained-run stack attachment.

## 0.22.3 - 2026-10-15

- Supply one minimal-diff policy and sensitive-path inventory for worker self-review, independent reviews and paired review packets.

## 0.22.2 - 2026-10-15

- Use the coordinated window screenshot engine dependency closure.

## 0.22.1 - 2026-10-15

- Recover stopped native hosts through fresh process verification and preserved cleanup receipts without resetting session journals.

## 0.22.0 - 2026-10-15

- Verify and execute provenance-bound branch maintenance with one shared guard and exact push leases.

## 0.21.3 - 2026-10-14

- Prepare native workspace decisions in the selected account home before farm reviews. Refuse Grok reviews with account hooks or unverifiable hook safety. Suppress repository startup automation, preserve Git-readable content and enforce source write restrictions.

## 0.21.2 - 2026-10-14

- Align task helpers with adapter-sdk 0.13.0 so recipe hosts use one SDK version.

## 0.21.1 - 2026-10-14

- Align runtime dependencies with recipe-runner 0.34.1 so installed adapters and recipe hosts use one engine version.

## 0.21.0 - 2026-10-14

- **BREAKING:** Make acceptance commands read-only, transfer only schema-2 engine claims, and refuse retained schema-1 verdicts for current completion.
- Resolve completion's evidence-manifest requirement through the selected engine attempt, matching artifact validation without a root copy or symlink.

## 0.20.1 - 2026-10-14

- Use the coordinated recipe release for content-based dependency readiness and engine-owned evidence manifests.

## 0.20.0 - 2026-10-14

- Show the supplied publication base and leased rebase instructions for branch-maintenance tasks.
- Generate recipe-owned acceptance instructions using supplied helper commands; retain authorized untestable review and completion checks.
- Resolve publication manifest requirements and media references inside the selected recipe attempt.
- Route valid unresolved engine claims to human review and refuse local schema-2 verdict overrides.

## 0.19.0 - 2026-10-13

- Validate the current retained recipe attempt selected by the task pointer while keeping earlier packages intact.
- Resolve declared execution-template sources through an attested source binding.
- Accept the reviewer feedback path binding in template lint while retaining the required feedback artifact check.

## 0.18.1 - 2026-10-12

- Update shared runtime dependencies for bounded recipe log observations.

## 0.18.0 - 2026-10-12

- Consume the shared acceptance contract and engine-derived claims; automatic ledgers permit only audited untestable overrides (ADR-062).
- Execute declared deterministic checklist commands through mark and refuse completion without current passing receipts and logs. Track submodule revisions too; require submodule changes to be committed before checking the parent repository.
- Use neutral review/review-fix task and terminal contracts across execution templates and checklist helpers.

- Successful task completion requires verdicts for every registered acceptance criterion, including older contracts without an acceptance opt-in. Missing or unreadable ledgers fail closed; no-change and review outcomes retain their existing contracts.

## 0.17.5 - 2026-10-11

- Align the protocol dependency with 0.37.0 so consumers resolve one copy.

## 0.17.4 - 2026-10-10

- Publish with protocol 0.36.0 so consumers share one dependency copy. No code change.

## 0.17.3 - 2026-10-10

- Publish with protocol 0.35.2 so consumers share one protocol copy. No code change.

## 0.17.2 - 2026-10-09

- The native worker launch digest ignores `GW_URL`, the gateway URL the gateway now injects. A native session saved before the node reported its URL, or reached through another URL for the same gateway, still resumes or parks. Any other launch setting change is still refused. A node built from main never reports its gateway URL, so a gateway with this change sends no `GW_URL` to it and digests match. Only a node built from an intermediate commit of this change, one that reports the URL with an older digest, could see a mismatch. The detached native host belongs to the node and is upgraded with it. A running host is reused (`native/client.ts`), so it must be restarted along with the node.
- The review launch handshake fails fast on any Codex selection screen it doesn't know (for example "Hooks need review", footer "enter confirm · esc skip") instead of waiting it out and reporting the launch as started.
- `scripts/review-terminal.cjs` answers Codex 0.162's "Folder access" screen for a review workspace with option 1, Open restricted, once per launch. Codex shows it on every launch in a folder declared untrusted and saves nothing when you choose it, so no config can skip it. Any other prompt, including Trust, or a changed screen fails the launch with the pane excerpt and no key is sent. The launch receipt carries `folderAccess: "restricted"` when it answered.
- Publish with protocol 0.35.1.

## 0.17.1 - 2026-10-09

- `scripts/acceptance-ledger.cjs` is also called by `@farmslot/recipe-cli` `run`, which records a recipe's proof targets with `setAcceptanceVerdict`; its header now names both callers. No behavior change.
- Publish with protocol 0.35.0 so consumers share one protocol copy.

## 0.17.0 - 2026-10-04

- Docs refer to the recipe runner package as `@farmslot/recipe-runner` (renamed from `@farmslot/recipe-harness`).
- Publish with protocol 0.34.0.

## 0.16.0 - 2026-10-02

- Retain bounded, redacted native crash diagnostics and kernel process identities. Persist busy steering and preserve cancelled receipts in their task history. Initialize existing task directories through the shared runtime producer.
- Publish with protocol 0.34.0 so consumers share the current task and runner contracts.

## 0.15.1 - 2026-09-29

- Publish with protocol 0.33.0 so consumers share the current task and runner contracts.

- Refuse review terminal reuse when its recorded runner or model differs from the launch request.

## 0.15.0 - 2026-09-28

- QA tasks complete with one HTML report and structured evidence, without requiring a duplicate Markdown report.

## 0.14.0 - 2026-09-27

- Resolve acceptance requirements per worker flow, so fix-bug tasks can require verdicts without blocking review runs.
- Bind terminal-review task marks to the launch attempt so repeated bootstrap by delegated workers preserves parent identity and checklist progress.
- Static Claude reviews initialize workspace trust with the launch environment and keep tool-runner scratch files writable inside the review sandbox.
- The published `dist/` no longer carries compiled test modules. The build config excludes `src/**/*.test.ts`, matching the other workspace packages; 0.13.0 shipped 17 of them (`.js`, `.d.ts` and both maps each) including the native durability and review-sandbox suites.

## 0.13.0 - 2026-09-20

- `mark N` on a step whose box and timing event are already recorded is a true no-op: it prints `already marked N` and leaves SIGNAL.json untouched instead of rewriting it with a new timestamp. A resume from `blocked`, a box checked by hand, `start` and every terminal mark still write.
- `mark sub` registers and drives child checklist units (ADR-060): a parent step delegates to its own checklist and signal under `subtasks/`, written only by `mark`.
- `sub start <id> --step N --from <path|inline:text>` materializes `subtasks/<id>.md`: frontmatter stripped, `{{VAR}}` rendered from `inputs/handoff.json` plus `--var`, source and rendered digests recorded in `subtasks/index.json`.
- `sub <id> <n> | complete [--report PATH] [--mark-last] | blocked --reason … | status` maintain the child pair.
- While a child is unsettled the parent `mark N` for its step is refused, and parent `complete` / `no-change` (with the artifact-contract check) fail.
- A child `complete` ticks the parent box with a normal parent timing event; a child `blocked` blocks the parent signal with `subtask <id>: <reason>` until the child resumes.
- A child unit has no flow terminal contract: `--report` is its only artifact rule.
- `--from template:<id>` is refused: resolving a catalog id needs project template sources the task-dir engine cannot read, so materialize the template first and pass its path.
- The package `test` script ends with the `mark sub` end-to-end scenario, so CI runs it on a real task directory rather than unit tests alone.
- `farmslot-agent ac` records the acceptance-criteria ledger (ADR-060), the only writer of `artifacts/acceptance-status.json`.
- `ac set <AC-N> <proven|weak|missing|untestable> [--proof-mode state|visual|mixed] [--evidence path]... [--recipe-node id]... [--note …]` refuses an id the handoff does not list, a verdict or proof mode outside the vocabulary, evidence that does not exist or escapes the task dir, and a hand-edited ledger; entries stay in handoff order.
- `ac list` prints every criterion with its current verdict (`null` when unrecorded); `ac render` prints the coverage table ending with the `Overall recipe coverage:` line.
- `task init` persists the criteria as `task.acceptanceCriteria` in `inputs/handoff.json` (new `--acceptance` flag, repeatable), which is where the positional `AC-<N>` ids come from. `TASK.md` rendering is unchanged.
- Enforcement is a per-project opt-in: `mark complete` passes `--require-acceptance-status` only when the resolved contract sets `worker_terminal.acceptance.require` and the handoff lists criteria. The artifact contract check then fails on a missing ledger, any criterion without a verdict, and `weak` or `missing` unless the contract also sets `acceptance.allowWeak`. Without the opt-in a project whose templates write no ledger completes exactly as before.
- The package `test` script ends with the acceptance-ledger end-to-end scenario on a real task directory.
- Transitional: the `--require-recipe-coverage-if-recipe` rule is unchanged, so farm templates keep writing `artifacts/recipe-coverage.md` until the Phase 4 template pass moves them onto `ac render`.
- `summarizeAcceptanceStatus` accepts the registered criteria and reports `unrecorded`; `acceptanceCriteriaView` pairs them with their verdicts. Both mirror `@farmslot/protocol`.

## 0.12.0 - 2026-09-18

- `mark` records step names in SIGNAL.json (`step` and every `checklistTiming` event label) through the protocol's `checklistStepName`, the same name the gateway schema, Command Center and `mm-harness status --watch` show; its private rule kept the instruction tail.

## 0.11.0 - 2026-09-18

- `discoverTaskDirs(tasksRoot)` and `latestTaskDir(tasksRoot)` find the task directories `task init` (or a dispatch) wrote under a checkout's tasks root: the most recently signalled task wins, a checklist-only task is the fallback. For readers that want the task in progress in a checkout (`mm-harness status --watch` is the first consumer, in its next release) instead of each walking `temp/tasks` with its own layout assumptions.

## 0.10.0 - 2026-09-17

- Execution templates no longer declare a run mode. Selection matches flow, platform and domain; run mode stays an optional `task init` / `execution-template` input that matches project default rules. Conversation-driven templates opt out of the checklist requirement with `checklist: none` instead of relying on an `interactive` filename.
- Allow Cursor's Application Support directory and `/tmp/cursor-agent-persist-<uid>` in the review sandbox so `cursor-agent` can lock its chat and start.
- Retain exact terminal reviewer chat identities across managed worktrees.
- Share review filesystem protection between native and terminal launches while preserving task artifacts.
- Support managed review workers across native runners on macOS with source protection and exact model selection.
- Task documents no longer carry a `STATUS:` line; run state is the `mark` signal file (farmslot ADR-045) and the field had no reader.
- Recognize shared QA execution templates independently of static PR review.
- Run static reviewers with read-only source permissions and cancel native initialization safely.
- `writeTaskDir` drops the transition `writeChecklistManifest` option; a task dir never carries a default-valued `checklist-target.json`.
- Keep native worker state outside recyclable workspaces and support saved-conversation relocation across eligible sibling worktrees. Native sandboxed Git operations can write their repository metadata.
- Supervise leased worker sessions with duplicate-safe task delivery, retained conversation transfer, saved-session recovery, task-scoped history and verified process cleanup, including shutdown races where fresh OS checks confirm the processes have exited. Share asynchronous process scans and fail ownership checks when a census exceeds its deadline.
- Manage optional node-local native configuration profiles, retain native credential storage for default directories, and preserve session bindings across login rotation and recovery. Worker environments exclude node and gateway access credentials.
- Add standalone native conversations for Cursor and Grok through their installed runners and native login, with streaming, permissions, interruption and saved-session resume.

## 0.9.0 - 2026-09-13

- Add `task init` (library `taskInit` + `farmslot-agent task init`): the one producer of a task directory (`TASK.md`, `CHECKLIST.md`, `mark`, `inputs/handoff.json`, `inputs/worker-terminal-contract.json`) for control planes and harnesses alike. `handoff.json` now carries the selected checklist reference (`executionTemplate`) and, for Farmslot, `templateProvenance`; `inputs/execution-template.json` and `inputs/template-provenance.json` are no longer written. `checklist-target.json` is optional: absent means `CHECKLIST.md` + `SIGNAL.json`; `task init` never writes it, role switches do, and a control plane may write the default-valued file during a transition. The `mark` shim is one recorded command with a `FARMSLOT_MARK_CMD` override; `install-mark` is gone. `TASK.md` renders a `## Task` key only when it has a value (no more blank `PR_NUMBER:` / `TICKET_URL:` lines), and its checklist sentence no longer names Farmslot.
- Worker-template structure lint now rejects a flow template that still carries a `## Task` block or `TASK_DIR:` line (the task writer generates TASK.md); nested-loop role checklists may keep theirs via `lintWorkerTemplateStructure(content, { roleChecklist: true })`.
- Add idempotent native session creation with caller-reserved IDs, preserving live and terminal reservations across retries.
- Share native session and bounded workspace operations with execution nodes, with node identity pinned to each host and journal.
- Preserve native failed-turn diagnostics so clients can show login and provider errors.
- Add a supervised native session host with private local IPC, durable prompts and command receipts, event replay, and explicit saved-conversation recovery. Disable recovery for older Claude histories affected by documented native history-loss bugs.
- Include the proposed file changes from native tool events with permission requests so clients can display the action before approval.

## 0.8.1 - 2026-08-14

- fix(mark): generate and retain an opaque identity for each worker signal attempt.

## 0.8.0 - 2026-08-10

- fix(execution-templates): an explicit template id excluded only by the domain gate now fails naming the enabling source and domains; the participation gate is exported (`executionTemplateSourceParticipates`/`executionTemplateEntryParticipates`) as the single authority (MANUAL-000076).

## 0.7.0 - 2026-08-03

- Publish against `@farmslot/protocol` 0.18.0 so downstream recipe tooling resolves one protocol version.

## 0.6.0 - 2026-08-03

- fix(mark): step enumeration now skips informational sections (Acceptance Criteria, pre-merge, `<details>`) exactly like the gateway parsers — checkbox-formatted ACs no longer shift `mark N` onto the wrong box. Also tightens checkbox matching to `- [ ]` (no `* [ ]`), matching gateway behavior.

## 0.5.1 - 2026-08-02

- Align the published protocol dependency with 0.16.0 so downstream installs use one Recipe Protocol version.

## 0.5.0 - 2026-08-01

- **BREAKING:** Require structured run summaries when validating recipe artifact packages.
- fix(workers): resolve terminal artifact contracts by checklist so simultaneous worker, reviewer, review-fix, and CI-fix contexts cannot overwrite one shared contract.
- fix(workers): validate terminal artifact dispositions and keep nested review checklist progress scoped to the active worker context.
- feat(execution-templates): surface optional descriptions for selection guidance.

## 0.4.0 - 2026-07-26

- Add the shared execution-template catalog, selection, snapshot, and CLI boundary.

## 0.3.1 - 2026-07-24

- Validate retained recipe traces against their recipes and artifact attribution.

## 0.3.0 - 2026-07-24

- Fail artifact validation when the installed protocol rejects the canonical Recipe v1 envelope.

- **BREAKING:** Task artifact checks require Recipe v1 resolution metadata and exact reachable dependency documents.
- security: resolved dependency reads use digest-derived paths only.
- Validate authored recipes separately from their executed `artifacts/recipe-run` package.

- fix: worker-template lint now fails templates that omit `./mark` entirely when the resolved contract requires a terminal signal — previously such templates were skipped and produced no author-time issue (mark-less templates stay valid for `requireSignal: false` flows such as interactive pr-complete).
- fix: builtin `self-review` / `self-review-fix` contracts require the reviewer artifacts the templates actually produce (`artifacts/review-feedback.md` / `artifacts/report.md`) instead of `artifacts/learnings.md`, and the runtime flow-report mapping + heading inference cover both flows — unbreaks `yarn quality:worker-templates`, which was failing on main.
- fix: recognize CI-fix worker headings as the `ci-fix` flow and lint task-dir `mark --checklist ...` terminal commands, so `CI-FIX-SIGNAL.json` uses the intended report contract.
- build: declare `tsx` as a devDependency — the execution-template tests run through the workspace-scoped `run-tsx-tests.mjs` runner (`yarn exec tsx`), which cannot resolve an undeclared binary on a clean CI install.
- feat: add shared Markdown execution-template resolver/lint/new (ADR-049) with `farmslot-agent execution-template` CLI.
- refactor: rename the branch-maintenance flow `merge-main` → `update-branch` in the worker terminal contract, checklist marker, and task artifact contract.

## 0.2.0 - 2026-07-12

- fix: use workspace-linked `@farmslot/protocol` during local development so package builds cannot resolve a stale published sibling package.
- feat: the task-artifact contract check validates `artifacts/recipe.json` (envelope-only) and, when present, `artifacts/resolved-recipe.json` (in full, including flow-call resolution) against the shared Recipe Protocol v1 validator, with a local minimum-envelope fallback when `@farmslot/protocol` dist is not yet built.

## 0.1.1 - 2026-07-06

### Added

- Add `checklist-target.json` resolution to `mark-checklist-step.cjs` task-dir mode so `./mark` retargets to nested-loop checklists without per-role wrapper scripts.
- Add `--checklist` / `--signal` overrides on task-dir invocations; signal defaults from checklist basename when omitted.
- Add centralized nested-loop checklist/signal registry (`DEFAULT_CHECKLIST_TARGET_REGISTRY`, `CHECKLIST_TARGET_BY_AGENT_ROLE`) and path helpers in `checklist-target.cjs`.
- Add sync test ensuring `checklist-target.cjs` constants stay aligned with `@farmslot/protocol/checklist-target`.

### Changed

- Task-dir `./mark` now requires a valid `checklist-target.json`; missing or invalid manifests fail with a teaching error instead of silently falling back to worker `TASK.md`/`SIGNAL.json`.
- Remove the legacy explicit-args mark surface (`mark <task.md> <signal.json> <step>`); task-dir mode is the only supported invocation.

## 0.1.0 - 2026-07-06
