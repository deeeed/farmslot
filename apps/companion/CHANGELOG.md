# Changelog

All notable changes to `@farmslot/mobile` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.15.0 - 2026-12-03

- Add photo/screenshot library picker (`expo-image-picker`) and device file picker (`expo-document-picker`) to the native conversation attachment picker, add Android Share Sheet intake (`Share → Farmslot`) via a local Expo module routing shared screenshots, files, and text into Co-Pilot, and upgrade `@siteed/audio-studio` to `4.0.0`.
- Add `NativeVisualCard` and wire `visual` interactive cards in Companion using the existing sandboxed `react-native-webview` with `about:blank`-only navigation locking, fullscreen modal, and tap-to-annotate feedback dispatch.
- Add a live Context Fill meter pill and action sheet in Native Conversation with exact token breakdown, one-tap Compact, and prefilled New session here actions.
- Add native conversation display mode toggle (`quiet` / `standard` / `verbose`) with AsyncStorage persistence, single-pill quiet turn summaries, composer slash-command bar (`/quiet`, `/standard`, `/verbose`, `/visual`, `/compact`), and a Conversation Artifacts sheet indexing all emitted interactive cards.
- Fix Companion Co-Pilot duplicate session listing and hidden `terminalReason` UX: deduplicate `copilot.nativeSession` from standalone native sessions across all Co-Pilot runtime statuses (including `failed`, `stopped`, `stopping`, and `ambiguous`), surface `terminalReason` inline in the embedded Co-Pilot screen and pinned Sessions card, and badge/route Co-Pilot's session in `/native` directly to the Co-Pilot tab.
- fix: invoke `eas-cli` via `npx --yes` (with `EAS_CLI_BIN` override) in Companion release scripts instead of `yarn dlx` so Yarn Berry `npmMinimalAgeGate` does not block releases
- Add opt-in gateway compressed voice dictation mode (`Auto`, `Gateway`, `On-device` engine selector in Settings) using `@siteed/audio-studio` compressed AAC recording and authenticated upload to `/api/voice/transcribe` without requiring local Sherpa-ONNX model downloads, with seamless on-device fallback when offline or disabled.

## 0.14.0 - 2026-12-02

- feat: add contextual "Ask Co-Pilot" handoff buttons on Run Detail, Decision Workspace, and warning/offline Fleet machine cards navigating to `/(tabs)/copilot` with sanitized, length-capped drafts
- Upgrade `@siteed/audio-studio` to `4.0.0-beta.1`, configure Android `voiceRecognition` audio source and typed `startRecordingErrorCode` error messaging for Co-Pilot local voice dictation, cancel active dictation on `AppState` backgrounding, and disable Send/Steer while transcription is in progress.
- feat: add collapsible Live Active Operations & Decision Dock (`CopilotOpsDock`) inside Mobile Companion Always-On Co-Pilot, reading cached runs and decisions from existing stores with quick links to decision/run workspaces and one-tap Ask prompt drafting into the live Co-Pilot composer
- feat: add mobile Always-On Orchestrator Co-Pilot controls (autostart switch, Local Sparks · DeepSeek preset pill, autostart safety tier, offline skip/fallback selector, and live fallback/skipped status pill)
- Add 1-tap on-device local voice dictation directly in the Companion Co-Pilot and native conversation composer (live waveform bar, elapsed timer, Transcribe to draft, Stop & Send, Settings shortcut when no local Sherpa ASR model is downloaded, and safe temp audio cleanup) and upgrade `@siteed/audio-studio` (`3.2.2`), `@siteed/audio-ui` (`1.1.2`), and `@siteed/sherpa-onnx.rn` (`2.0.2`).
- Hide closed and failed standalone native sessions by default on the Sessions tab and add a compact "Show closed (N)" toggle to reveal them on demand.
- Render mobile-first `media`, `diff`, `review-gate`, and `confirm` interactive cards in `<NativeInteractiveCard>` using authenticated `ArtifactImage` previews, collapsible diff hunks, safe review-gate reply actions, and `tab: 'diff'` navigation to run and slot diff screens.
- Add OTA-compatible multimodal attachment support (clipboard image/text paste, camera photo capture, audio clip recording, markdown/JSON notes, preview chips, capability gating, and sent attachment badges) to Companion native chat.
- Render interactive `choice`, `dispatch`, and `navigate` cards with Runner/Model/Effort pickers, typed semantic deep links, reply delivery, local Dismiss, and derived Replaced states inside native conversations.
- feat: render a compact expandable inline run checklist & step progress strip above the native conversation timeline for farm-linked worker runs using cached `run.get` and `task.progress` observations
- feat: render collapsible live thinking cards with auto-collapse, ANSI-stripped streaming tool output tails, inline compact tool diffs, enriched read/search work fold labels, and per-turn telemetry pills in Companion native conversations
- Added native tmux touch-swipe scrolling in `XtermTerminalView`, `TerminalViewSurface`, and `WorkerTerminalScreen`: batches alternate-screen touch-swipe deltas (`remoteScroll`) and coalesces them through a single-in-flight `terminal.worker.scroll` / `terminal.scroll` queue so swiping scrolls `tmux` copy-mode smoothly on `agy`, `claude`, `codex`, and shells without injecting SGR mouse sequences or arrow keys.
- feat: rename the Companion Terminals tab and screen to Sessions with All/Native/Tmux filtering, a pinned Co-Pilot card, and standalone native sessions alongside tmux workers
- Rank `wss://` pairing exchange URLs ahead of plaintext `ws://` URLs (preferring Tailscale within each transport) so Companion redeems pairing codes over TLS whenever available.
- Tighten Native Chat header and message spacing (replacing per-message Copy buttons with long-press copy), add a state-aware multiline composer (`Send` when idle, `Steer`/`Queue` + compact `Stop` while running), remove empty top status placeholders on Sessions, and align Review tab status colors and labels with Command Center so active review-loop runs never show red `FAILED`.
- fix: wait for awaited EAS build completion and submit its exact build id when running Companion `release.sh --submit`

## 0.13.0 - 2026-11-30

- Read the fixture token at execution time in `backlog-review-connect.recipe.json` instead of passing `token` as a recipe parameter.
- Add Antigravity Copilot capability coverage and live native conversation smoke support in Companion.
- Show and seek the full recorded timeline in the Companion evidence player.
- Show known run costs by phase and exact review-round prices in Run Detail.
- The Runs list matches Command Center: product runs list before eval runs (comparison lane) and eval-only families after product families, eval runs carry an EVAL · <variant> marker and an accent edge, and the lane filter adds Hide evals.
- Keep Resume conversation and its saved runner configuration in the footer of closed conversations while you scroll the transcript.
- Show runner configuration refreshes and blockers in the native profile picker, with the gateway’s reason.
- Add repo-owned Companion iOS live smoke entrypoint (`apps/companion/scripts/agentic/companion-ios-smoke.sh`) that runs against a dedicated ephemeral simulator and isolated gateway/Metro ports with PID/process-group ownership checks, verifies entry-to-seal Git source identity, and confirms full teardown of recipe, agent-device daemon, gateway/detached native host, Metro, and ephemeral simulator on pass, failure, or signal.
- Replace the token/password/none switch with one sign-in field; a password or pairing code is exchanged for a device session and never saved.
- Add Android native WebSocket redirect protection (`withNoWebSocketRedirects`) and bump Android `runtimeVersion` for fresh native release builds (maintainer-approved scope).
- Dismissing a pairing link keeps your saved gateway and returns you to your connected workspace.
- Restore cold-opened run evidence and Run Detail links after Companion verifies the startup account.
- Restore the saved recording time when opening a timed evidence link on Android.
- Fix Companion terminal viewer injecting raw SGR mouse and focus escape sequences (`^[[O`, `^[[I`, `^[[<0;...M`, `^[[<64;...M`) into panes without SGR mouse parsing such as Antigravity (`agy`).
- Show the active recipe breadcrumb and overall progress in the Companion recipe HUD.
- Gate review rows label a fix the gateway accepted without a reviewer "fix accepted without re-review" in amber and never count it as an approval.
- Show high as the omitted PI effort on every companion backlog picker.
- Refresh package waits while the gateway waits for a worker still finishing its turn, instead of timing out first.
- A child unit left open by a stopped or replaced reviewer reads "owner ended", muted, with no current step, instead of live running work.
- Native conversations on Android stay at the end when they open and while a turn streams, and follow again once a fling back to the end comes to rest: the follow distance reads the content height only from content-size changes, and the end of a fling's momentum updates it.

## 0.12.0 - 2026-11-15

- An assigned review card uses the same reasoning-effort label as Command Center. A blank effort reads "default". A stored "off" stays "off".
- Workspace installs leave Sherpa downloads to Companion's native build hooks. Prebuild, local Android/iOS builds and EAS fetch and validate the native libraries before compilation.
- Tap checklist step titles to show or hide their instructions, collapsed by default.
- Add Clipboard under Advanced: tappable Links and copy-ready text agents sent you, one-tap Copy, and a banner when a new clip arrives.
- Follow native and Co-Pilot conversations through the shared incremental stream, preserving saved history and draft handoffs.
- Render native ACP tool edits with the shared diff formatter and persistent tool disclosure.
- Native conversations draw assistant replies and proposed plans as native markdown with highlighted code blocks, adopted from T3 Code's mobile renderer.
- File links in a reply (`path:line`, `#L12`, file-named inline code) show as chips; tapping one opens the session's file at that line in a native, highlighted viewer, and markdown files open rendered with a Raw toggle.
- Tool edits and each turn's changed files open in T3 Code's native diff view with syntax highlighting.
- Native conversations: every message, tool command, raw tool output and plan has a Copy action that copies its exact text, and http(s) addresses in message text open in the browser. Other schemes stay plain text.
- Keep the native conversation composer and its text visible above the Android keyboard while typing.
- Restore the Review History choice from shared links and retain it across native tab navigation.
- Restore local native conversations from links that omit the execution node instead of showing a blank screen.
- Run Detail no longer logs a duplicate-key warning on every open: the title stopped sharing the linked-tickets control's key, which still resets the ticket draft per run.
- Fleet, Decision inbox, PR dashboard, Backlog, Roadmap and Co-Pilot open again from Advanced, links and the inbox notification instead of landing on Review, and pairing or a deep link no longer stacks a second copy of the tabs.
- Keep review refresh pending until the gateway responds or disconnects.
- Offer the shared fresh-chain choice when requesting a PR review.
- Show sync progress ("Syncing fleet · 20 of 107") while a fleet or PR list catches up after a reconnect.
- Reuse held review source and request missing files through batched reads.
- The native stream stack proof script waits for the gateway's now-asynchronous sign-in checks.
- The review-curation proof script reads GitHub through a local HTTP fixture instead of a fake `gh`.
- Keep long native conversations smooth while they stream and while you type: the transcript renders only the messages on screen, and a message that did not change is not drawn again.
- Lists read the smaller `run.list` rows. Evidence chips, the evidence count and the recent-family Diff button use the gateway's evidence summary. Run detail paints its header card (status, ref, tickets, title, terminal tile, slot line) from the list row while `run.get` loads, in the same layout as the loaded screen, so nothing in it moves when the detail lands. Run detail, gate review and the artifact viewer read `run.get` for everything else: when a newer list row arrives first, the header shows its status while the package and evidence stay on screen until the reread lands. Run QA from a finished review reads the review from `run.get`, whether or not the run is in the loaded list, before it opens the request, and says so when that read fails.

## 0.11.0 - 2026-11-05

- Jank check: `yarn recipe:run:jank:android` drives the bottom tab presses, the Review and Terminals list scrolls and an idle Review on the slot's Android device and fails when a flow drops under 30 fps sustained, or a tab press takes over 210 ms at p95 or 250 ms at most (from the touch to the end of the last frame that started by two vsyncs after the tab's post-commit `[farmslot-perf] shown` logcat line, which each measured tab screen logs from the second animation frame after it takes focus; it can over-read by up to ~2 light frames, and could still miss a mount frame that starts more than two vsyncs after the marker, not seen in 24 Pixel 6 presses). 60 fps and 100 ms are reported as targets, never failed on. The limits are recipe parameters, and the recipe records a baseline (release build 7da49c4df on a Pixel 6 at 90 Hz: p95 128 ms, max 134 ms) for each failure to quote. `--param run_id=…` adds opening a run and going back; opening a terminal (`--param terminal_open=sandbox`) is for sandbox gateways only, because it resizes the pane. A flow whose capture has a gap (adb polls failed, gfxinfo overwrote frames) is inconclusive and fails the check instead of passing. It reads native frames from adb gfxinfo, so it runs on a release build of the development variant too, with video off.
- Review, Terminals and every other offline view no longer stay empty ("Downloading active runs…", "Reading…") after the app is updated while open. Android relaunches the app over itself after an update, and the new screen mounted before the old one closed; the old one's teardown closed the offline cache under the new one, and nothing reopened it while the gateway connection stayed healthy. The cache and the run lists now stay open until the last screen holding them closes.
- Store and preview builds carry native code for ARM devices only (arm64-v8a and armeabi-v7a); x86 devices without ARM translation, such as older emulator images, can't run them. They also build one Gradle task at a time and compile Kotlin inside the Gradle JVM, to fit the cloud build worker's memory with Expo SDK 58's native modules. Development builds are unchanged.
- Looks right / Issue read as unavailable (dimmed) wherever they can't record a verdict: no verdict bound for you, the run not taking commands, or evidence replaced since the recording opened.
- Review evidence from a run with an output review pending opens that review's evidence, the files the run screen listed, instead of failing with "… is not evidence for AC-n".
- A recording opened from Review evidence has an "ACs" toggle over the player: every criterion at the moment the recording reaches it (the table of contents Command Center's review shows), the current one with Looks right / Issue, and previous / next. Tapping one plays from there.
- AC rows name the recording their verdict comes from. After a re-recording, the gate's older evidence reads "Evidence replaced" instead of red "Not proven" or an invalid package next to passing steps.
- Start on "Node default account" no longer waits for the node's profile list; a slow or failed list read only affects the profile choices. A selected profile still waits for its login status (ADR-057 Amendment 11).
- Bottom-tab presses and idle screens no longer stall: Review re-renders only the runs that changed (a run's pipeline clock and checklist re-render on their own), fleet, decision and filter refreshes leave it alone, and Terminals keeps its rows while hidden instead of rebuilding them on every return. Filter sources sort with one shared collator instead of `localeCompare`, which Hermes makes build a collator per call.
- Runs waiting on a decision keep their evidence on the phone, so review opens at once on mobile data or offline: screenshots on any network; recipe videos and large images while connected over a LAN route (the app's Wi-Fi signal), as files named by their digest, verified on write and matched to their package, in the cache directory of the signed-in offline store and deleted whenever that store is (sign-out, principal change, refused credential, or eviction past the store limit), cancelling any download in flight. A file the OS reclaims is forgotten and loads again. At most 400 MB, where a newer gate displaces only older ones; a gate's media goes once it is decided. Players and image viewers read held files silently. A file's SHA-256 is computed natively off the JS thread, so a tab press never waits behind a video being checked, and the `[evidence-media]` log names each download as it starts.
- Start native conversations from a prompt, a filtered workspace or custom directory on a catalogued machine, and shared harness/model/effort controls.
- Screens read from the local store; only commands and the ADR-071 Amendment 2 exceptions reach the gateway, and CI fails on any other gateway read.
- Measure shared RPC and offline cache performance, with authenticated diagnostics and action budgets.
- Restore shared display choices from links, support sharing through the configured app scheme without a web URL, and preload recorded review rounds.
- Videos in retained HTML reports open in the existing native artifact player through a report link, using the same report-relative paths as Command Center.
- Run Detail opens on the run instead of a skeleton. While run.get has nothing usable to show (it is loading, or its data would read as saved, as offline), a run in the Review or History list renders from that list row. Over a saved run.get the row shows only when it was updated later. Usable run.get data is not replaced by a row while a reread is pending. After a failed reread it stays on screen, with actions stopped, while its last good read is under 60 seconds old; after that a newer row shows. In the gate metrics, the cockpit counts and hints, the before/after panel and the focused-artifact card, what a row leaves out (the artifact manifest, large decision payloads such as review findings) reads as "not loaded" until the full run arrives, instead of as zero. A row whose run.get the gateway refuses, such as RUN_NOT_FOUND, is dropped. Run actions, including an interactive packet's terminal message and decision resolution and the cancelled run's slot release, wait for the current run.get. Only a run with no local copy at all shows the skeleton.
- While a list row is on screen, the status line dates it from the run list ("Saved run · age") without a second age for run.get, and still reports run.get's errors. Retry rereads the run list too when that list read failed.
- The saved-review card shows only for a run that has a saved review, and its Retry can be pressed after a failed read.
- The resource posture card's loading state holds the space of the card its read lands as, sized from the posture saved on the run, so a read that matches the saved posture no longer moves Timeline. It still moves by the difference when the live read lists a lease or resource wait the record doesn't, or lands as the shorter error card.
- Keep untimed recording reviews playable with criteria navigation and same-attempt inspection screenshots without claiming AC bindings.
- Stop held checklist timers at the end of their owning work.
- Use the shared longer current-run read window for gate verification, while retaining the bounded timeout and existing action guards.
- Show each review round with its following fix using the shared history model.
- Show a discreet offline indicator on every screen and share automatic gateway recovery with Command Center. Native network-change support requires a new 0.10.1 build.
- New native sessions offer the Pi and OpenCode models of the node the session will run on, instead of only the default.

## 0.10.0 - 2026-11-01

- Expo SDK 58: React Native 0.88.1 and React 19.3.0, with the matching native modules (Gesture Handler 3, WebView 14, Reanimated 4.7, Worklets 0.13, Skia 2.14, FlashList 2.3). It is a new native runtime, so it ships as a store build, not an over-the-air update. The expo-router patch that keeps encoded query values intact (pane ids such as `%225` in links) moves to expo-router 58.0.29.
- A plan-mode native conversation's proposed plan has an Implement button: it starts a new session on the same runner and directory in default mode, sends it the plan to carry out, and opens it. Codex stays in plan mode within a conversation, so the plan runs in a new one.
- One terminal screen: a slot's Terminal tab, run and decision links, review-worktree runs and Terminals all open the same terminal on the tmux pane the link names. The app finds the pane itself (the agent's recorded pane, or the pane the slot's or run's machine links to it), starts a missing slot or worktree session, and opens a native worker's conversation instead. Send from a slot or run still goes through the runner (a PR-completion run records it as an instruction); typing always writes to the pane. An unsent draft is kept per pane for every terminal (older per-slot drafts are not restored). The old slot terminal's header card, tail and history options, workspace rail, task progress, run warnings and Copilot retarget chip are gone; those facts stay on the Slot, Diff and Run screens. Old /run-terminal links redirect.
- Connection status shows once, in a few words: the banner is one muted line ("Gateway offline", "Gateway not answering", "Sync failed" or "Gateway outdated") with Retry and Profiles, screens under it no longer repeat offline text or read errors, and screens without it, the worker terminal and native conversations among them, say "Offline" once, in the terminal's top corner, where the floating actions don't cover it. The terminal key bar no longer shows the worker inventory's error in red, and the Review tab no longer adds "Connect to gateway to see runs" under the banner.
- A native conversation on a runner that can take a message mid-turn (Codex) has a Steer button next to "Queue message": while a turn runs, it adds your message to that turn instead of waiting for the next. Its label reads "Added to the running turn". The composer frees as soon as the runner accepted your message and the conversation shows it, so you can steer or queue while your own turn runs.
- A native conversation shows a Codex or ACP runner's plan: its checklist inside the turn, updated as the runner works and folded to "3 of 5 steps" when the turn ends (unless you watched it run), and a proposed plan as a card with a Copy plan button.
- A native message queued for the next turn has an Edit button that takes it out of the queue and back into the composer, so you can change it and send it again. Sessions on an older native host show no button.
- A message sent in a native conversation appears at once at the end of the conversation, with its delivery state ("Submitting", "Queued for the next turn", …), until the conversation shows it, instead of only a status line under the composer. A queued message the session never took (it was closed meanwhile) goes back to the composer instead of disappearing.
- Saved data is the normal state: a refresh, a read the gateway superseded, or a reconnect shorter than a minute no longer shows "Saved …, Ns old. Actions wait for a current read.", "Runner keys wait for current worker inventory.", "Fleet source is stale…", "The file observation changed during this read", the yellow or red connection banner, or the terminal's red "Waiting for gateway connection."; those appear only offline or after a failed read past the shared one-minute threshold, in the view's fixed status slot. An unreachable gateway shows the disconnected banner after a minute even while the app keeps retrying; coming back from the background starts that minute over, so returning to the app shows nothing while it reconnects. Typing, control keys, sent text and pane commands keep working on held data through rereads and short reconnects (keys typed during a reconnect are sent once it is back; keys whose request failed before reaching the gateway are sent again in order, and after two such failures the terminal shows a muted "Sending…" in its usual error line, but not while its own status already says the connection is down; a batch whose reply was lost, or that the gateway refused (a pane not open yet, access refused), is sent again as is, numbered in its stream, ahead of the keys typed meanwhile; refusals wait up to 30 s between tries. The gateway and the pane's node type each number once and the pane keeps that record, so keys arrive exactly once with no prompt, across a gateway restart too. There are no Resend or Discard buttons: a batch goes again only to a gateway that can drop it as a repeat, so on a gateway without numbering, a node that predates it, or a restart or rollback to a gateway from before pane records, keys that may already have been typed are dropped with a message to check the terminal, never typed twice, and the input line starts over. A host whose tmux is older than 3.0, or a worker pane reached only through a node not yet updated, refuses terminal input with a short message), and the slot and worker terminals send keys one request at a time, so they arrive once and in order. A worker terminal no longer waits for the worker inventory before sending keys, runner keys or a resize: that read can take longer than its 10 s limit on a busy gateway, which left the terminal stuck on "Wait for current worker inventory before acting." It stops only when the node's own pane list no longer has the pane, and says so. A slot voice draft clears the input line only once it has been sent, so a refused send keeps the typed text. Verdicts, gate decisions and native worker launches still wait for a current read; their buttons only disable during it.
- Slot and worker terminals take typing from an input line under the terminal: the phone's keyboard edits a native field, which shows each character as typed and sends every change to the pane in order (several characters per request while one is on its way), and Return sends Enter. Typing straight into the terminal, which garbled fast keyboard input into repeated fragments (`the`, `he`, `e`), is off by default; the key bar's ⌨ Line / ⌨ Direct switch turns it back on. Without it, scrolling stays in the terminal's own lines instead of putting tmux in copy mode, where typed keys stopped reaching the shell; older output is under History. The special keys stay on the key bar, which gains ⌫ for deleting past the input line (Gboard reports no Backspace in an empty field), and a slot terminal's key bar takes every press in order instead of ignoring presses while one is on its way.
- Opening a slot or worker terminal no longer types `0;276;0c` (or a similar reply) into the shell. The terminal answered the tmux client's start-up queries, and through a slow gateway the answer arrived after tmux had stopped waiting, so tmux typed it into the pane. The terminal now leaves those queries unanswered; tmux works without them.
- A worker terminal screen and a native command's output keep a terminal hyperlink's text (a file path or URL a tool printed as a link) and everything after it, which were dropped up to the last link on the screen.
- While a native session runs a turn or waits on a request, the composer's button reads "Queue message" and queues the message for the next turn, as in Command Center, instead of staying disabled until the turn ends. A queued message no longer offers "Retry same message", and a message that could not be sent (the conversation was resumed elsewhere meanwhile) goes back to the composer instead of waiting on a delivery.
- A native conversation names tool calls by what they do, "Run npm test", "Change a.ts, b.ts" or "Read a.ts", in the tool row and the working status, instead of runner names such as `commandExecution`. A command's details show the command and the last 10 lines it printed, with its raw input and output one tap away.
- A resolved approval or question stays in the native conversation: "Approved: rm -r build", "Declined: …", "Answered: Which file? → a.ts", or "Resolved: …" when the session's host did not record the decision.
- The family change ledger needs a latest run before it offers its evidence files.
- A finished turn's tool calls in a native conversation fold behind one row at the end of the turn, "Worked for 4m 12s · 6 tools", that opens them in place. A turn you watched run stays open, with any tool you opened still open.
- A native conversation shows its state on its own line; while a turn runs, how long it has worked and the tool it runs now ("Working · 1m 12s · Bash").
- A long message in a native conversation, such as a worker's dispatch prompt, shows its first lines with "Show all · N lines". Opening it, or a tool's details, keeps your place instead of scrolling to the end.
- Scrolled up in a native conversation, a "Latest · N new" button jumps back to the end and follows new output again.
- Deleting a gateway profile that still holds a sign-in no longer stops at "Sign out this device before deleting its profile.", which no control on Settings could do for a profile that was not the active one. One confirmation says the delete signs this device out of that gateway; the gateway revokes the device when it answers, the sign-in is forgotten on the phone either way, and Companion says when the gateway did not answer, so the device can be revoked from Command Center.
- A pair link, `farmslot://pair?payload=<pairing QR payload>` (`farmslot-preview://` and `farmslot-development://` for those builds), opens the connection screen, shows the addresses it would pair with and any saved sign-in it would replace, and pairs only after you confirm, with the same single exchange, single-use code and expiry as the QR. `farmslot://connection?payload=…` does the same. One pairing runs at a time across screens, each payload is handled once, and pairing data larger than a QR can hold, or with more than 16 addresses, is refused before any exchange.
- Pairing from a QR works again for a gateway this device was already paired with: the new sign-in replaces the saved one instead of failing with "Sign out this device before replacing its person login." Nothing is saved until one of the paired addresses answers, and a pairing that fails while saving puts back the sign-in it replaced. One scan runs one exchange, and the scanner closes when pairing fails, so a spent code no longer shows "Pairing code is invalid or expired" over the real error. The next address in the QR is tried only when the previous one could not be reached, never after a gateway received the single-use code.
- The native conversation takes its transcript, delivery label and input-lock helpers from the shared client cache instead of its own copy, so a queued message shows "Queued for the next turn" as in Command Center.
- The native conversation message field, Send, Stop and request answers no longer lock each time a streaming worker writes or its run changes. They wait for a current read only while history is saved: restored from storage, offline, after a failed read, or reads superseded for 60 s.
- Reserve one read-status row per view and open Sources in a disclosure, keeping polling, saved ages and read errors from moving the surrounding controls.

## 0.9.0 - 2026-10-30

- The shared gateway cache reads less: a change to another slot or workspace no longer rereads every held view, farm-wide slot changes reread fleet and slot PRs at most every 10 s and the PR list at most every 30 s, a failed read waits as long as it took before the next automatic try (doubling up to 5 min), and the offline prefetch checks an active run's slot head at most once a minute. A run list restored at a cold start shows the same saved time as the live one.
- Quick actions no longer hide the rest of the app from VoiceOver on iOS.
- Evidence images and gate diffs no longer restart their reads or rebuild a loaded image on every connection status change, which aborted large downloads and could drop a failed read; reads still retry on reconnect and when the signed-in profile's headers change.
- On gateways with version lists, run history shows every live run instead of the latest 80, filled and caught up in pages that each finish within the 60 s request timeout. Older gateways keep the 80-row read. The offline-store baseline measures run list reads to the merged list, after the last page.
- Run and slot Diff screens observe the prefetched active-run diff online and offline. The slot diff base is the stack base, then the project's default branch, then main.
- Prefetch pending gates, then active runs, into the device store. The gate package diff on the run Diff tab and evidence images up to 2 MB open from held content offline; live reads are shown and stored only when their bytes match `diffHash` or the manifest `sha256`, and a mismatch says so instead of loading the same file.
- Decision CI context and the review dispatch picker observe shared PR, model catalog and visible-model observations; Refresh stays an explicit GitHub check.
- Read review history task files, recorded diffs and finding source through the shared workspace cache; slotless review runs keep their frozen commit reads.
- Share PR dashboard observations and revalidate native profiles and terminal targets through the current owner's cache; keep explicit upstream checks and stale-action guards.
- Share observed project and template choices and restore bounded projects, backlog, roadmap, work graphs and dispatch queue offline with readable saved-age captions. Graph details and queue rows are read-only; read failures offer Retry. Observe PR automation and the shared copilot in memory. Source notices replace healthy planning, PR-queue and copilot Refresh controls; error Retry reads only failed queries. Actions require current observations and authority; commands stay live-only.
- Keep the last 200 conversation messages for ten sessions in the shared offline store, with saved age, read retries and disabled stale controls.
- Open saved native conversations under their retained workspace scope after an offline cold start; actions still require current authority.
- Preserve a saved conversation's position while offline connection retries continue.
- Bind run report visual judgments to the pending output-review snapshot and block submissions when evidence, progress or review context changes.
- Send terminal typing and control keys in order, batch pending keys, and cancel unsent input when leaving a terminal.
- Stop fleet recovery observations when its dialog closes; retain explicit release guards while background checks finish.
- Add reversible criterion drafts and approval counts using the same gate model as Command Center.
- Show saved fleet recovery rows immediately while current workspace inspection runs, retaining them on read errors.
- Copy or share the current view’s Command Center link from one floating quick-action menu, with menu and long-press access to the existing voice recorder. Configure the web URL per gateway profile; Android builds now include Clipboard.
- Show shared fleet workspace status, release-and-update actions, local-work confirmation and recovery progress.
- Use the shared acceptance source and proof presentation, including pending instructions and exclusions, and preserve steering identities across retries. Text composers use guarded semantic delivery for both run-bound and bare-session targets.
- Show shared CI-watch status and live poll/timeout countdowns as plain text on run cards and pipelines.
- Show completed checklist durations and live current-step elapsed time in Worker progress.
- Share worker inventory across workers, keyboard context and terminal controls, with explicit unavailable states and Retry.
- Keep run source and covered tickets on one compact line without duplicate ticket pills; show shared total and current-step elapsed time on the existing metadata line.
- Keep review posting blocked after a failed refresh until the revised review is loaded.
- Show one combined findings and evidence approval and send both explicit reason fields from either gate surface.
- Show the same covered Jira tickets in run cards and detail, and find runs by any linked key.
- Show the same current-checklist progress beneath run pipelines in lists and detail.
- Open every native run conversation beside slot terminals and show open gates, structured review and fix history, and recovered review failures from the shared models.
- Show the existing shared review history panel on run detail while rounds run, as well as at the gate.
- Verify exact reviewed line selection for line comments using the shared source context.
- Open the current worker or reviewer directly from the run header. Terminal requests retain the exact actor binding; finished runs show a disabled action and reason. Worktree terminals reuse the existing terminal screen.
- Publication blockers show finding details and inline actions from the shared gate model. WARM locks retained reviewer settings and refuses unavailable sessions. Evidence judgments stay pending until the gateway responds.
- Run pipelines and run-detail headers share the current worker/reviewer activity with Command Center, including the review round and elapsed time.
- The gate review and the decision workspace's gate show What's blocking publish at the top, with the same one-action-per-blocker list as desktop: Skip this criterion…, Accept findings and publish…, Give it another round. Mark untestable is now Skip this criterion…, with a styled reason sheet and a clear confirm. A criterion's state reads as a status badge rather than a button. Blockers, tabs and expanded reason sheets scroll together so long lists keep the publication footer reachable.
- The gate review offers Accept Review Findings and Publish when the gateway allows it: it lists the open findings and asks for the reason before sending.
- Run detail, the gate review, the decision workspace's prerequisites and the evidence view show the reason a person can act on, for example `Review rounds spent: 4 issues open`, instead of 'Fix and pass review' when fixing is not offered.
- A run waiting at its open human gate shows `Needs your decision` with the gate's readiness reason in the runs list badge, the mini pipeline and the run header, and the run detail pipeline no longer marks its gate blocked.
- The decision workspace and gate review show reviewer attempts that ended without a verdict next to the review rounds once there is one, for example `Review rounds 4/5 · 1/3 no-verdict`.
- A cancelled run that still holds its slot shows it in run detail with Replay from <step> and Release slot side by side, and the fleet card reads "held by cancelled run <id>" with Release slot. Release resets the checkout, as deleting the run does, after a confirmation; a refusal shows its reason.
- Run acceptance: a run that is still working no longer shows its evidence as Invalid before the worker finishes. A criterion row shows More and Review evidence only when they have something to open, and while nothing is assessed the panel shows only its counts line, with the list on demand; it opens once a criterion is assessed and not all are proven. Check details lists a criterion's recipe nodes, as Command Center does.
- Terminal and replay checks use the shared terminal status helper.
- A blocked run shows its reason and the step it stopped at. The run detail badge and the runs list read `Blocked: <reason>` on one line, and the pipeline and the step list mark that step amber, the step list with the reason as its detail. Before, it read as done.
- Reload a run's recorded evidence each time the gateway reconnects, as run detail already does for the run itself. Run detail, the artifact viewer and the decision workspace opened before the connection was ready, or during a gateway restart, now show the run's report and recipe evidence without being reopened, and a reconnect keeps an open viewer and its position. A failed re-read no longer empties the decision workspace's recipe evidence, and the artifact viewer's recipe error clears after the next successful read.
- Show a Run results card on run detail with the run's retained report, the same results Command Center shows. The report bytes are verified against the retained bundle, and an HTML report (a QA run's per-criterion verdicts, coverage gaps and evidence) renders as a page with scripts off. Tapping an evidence link in it opens that retained artifact in Companion, a web link opens in the browser, and nothing else loads; recorded case claims show beneath it. The decision workspace opens reports through the same viewer. The acceptance tally now matches Command Center and shows no proven count before any criterion is assessed.
- Count a family's active runs with the same rule as Command Center and the Review queue, and download every active run.
- List the same active runs as Command Center: failed runs that still hold their slot stay in the Review queue, filters use the shared run-list view model, and archived runs leave the list at once.
- Show Send back to agent as the gate's primary action.
- Sources panel updates itself from the gateway's source revision: no Refresh, hidden when nothing is configured or pinned, and one summary line with details on demand.
- Stop listing host paths and log lines from step outputs as Evidence files.
- Show captured run output in output review Evidence when no step lists it, and keep every publish approval, overrides included, unavailable in the decision workspace while review findings or a fix are open.
- Show evidence loading and Retry independently of acceptance criteria, retaining loaded evidence if a refresh fails.
- Withhold publication approval while review findings or a fix remain unresolved, and show the shared review status until the fixed head passes review.
- Use compact shared acceptance rows, inline judgment progress and evidence-first gate tabs with a persistent approval action; keep supporting details on demand.
- A run that needs a decision shows it in the decision workspace with the same reason, findings or refused prerequisite, delivered head or report, and three actions as Command Center; an action that can't be taken shows why, and Accept needs a written reason. The Review queue labels it Needs decision, opens it with Open decision, and skips the held output review. When the gateway re-presents the decision (new output, a granted review round, a restart), the open workspace follows the new one and stays on it. Its run card says Needs decision instead of Failed.
- The evidence workspace reads a `review` criterion as "Checked in review" or "Awaiting code review" instead of its raw verdict (ADR-062 Amendment 18).
- Initialize SQLite resource storage in the platform cache directory, with a visible memory fallback and verified identity handling. Sources, fleet, run collections, full run details, slot workspaces and history, terminal and native-conversation run context, visual-review run context, diff and artifact contexts, family views, saved reviews and decision workspaces share live observations; saved results show their age and actions wait for current reads. Visual feedback retains replies in flight during refresh and prevents resending an accepted draft. Conversation controls keep their exact task binding and preserve unsent answers when a refresh interrupts submission. Idle slot diffs load without a bound run, and retained artifact/diff read failures offer Retry. Requires a new native build with Expo SQLite: the app version moves to 0.9.0, so updates for earlier builds never carry it. Native cold Runs and Inbox retain their original observation times, and stale visual judgments send no command.
- Add reproducible client-store baseline recipes with a dev-only native startup and websocket byte counter.
- Share persisted worker checklist observations across run lists, run and decision detail, slot/family workspaces, terminal contexts and acceptance panels, retaining their source errors and saved age through offline recovery. Acceptance and visual-review actions wait for current progress and evidence reads.

## 0.8.2 - 2026-10-16

- Show the shared no-code-review warning at publication gates.

- Reserve loading layouts and retries for gate, output-review acceptance, evidence and run views with shared skeleton shapes.
- Use one publication decision panel for gate and decision workspaces with explicit AC evidence actions.
- Remember person logins through gateway device sessions and confirm revocation before sign-out, while preserving service profiles.
- Keep recorded comparisons, gate galleries and AC evidence on their captured bundle when newer output is retained.
- Open Unassigned comparison media through its recorded selection, replacing the previous proof gallery.
- Show selected AC proof first and keep supporting files and checks collapsed in run reviews.
- Keep report and evidence links bound to their gateway-retained snapshot, including read-only stale reports.
- Use the shared timeline groups in the existing video viewer, keeping node details collapsed and failures expanded.
- Stop loading checkout authentication in Companion development scripts.
- Use the shared compact worker checklist view and preserve child-unit expansion.
- Show who an active run is waiting on in run lists and detail status.
- Confirm the secondary Settings sign-out action and retain sign-in with the shared 30-day expiry policy.
- Show and submit the resolved QA profile, require a choice for ambiguous farms, and retain admitted profile identity in run detail.
- Direct device setup to person pairing instead of build-time gateway token presets.
- Add the shared Sign out / switch account control to forget this device login and disconnect until explicit login or pairing.
- Render video comparisons with the shared media preview and open recorded moments and ordinary artifacts from their matching viewer selection.
- Reuse the shared criterion comparison model and synchronized Before/After zoom in the existing evidence workspace and player.
- Show the shared visual-review proof kind, delegation and reviewer identity.
- Remove the generic gateway-token fallback from automation configuration.
- Show authenticated visual claim reviews through the shared evidence model.
- Use the shared run evidence contract in package status and recovery guidance.
- Use shared verified claim overrides in publish and output review while preserving engine verdicts.
- Use the shared evidence-policy attestation action and reason input in the existing gate workspace.
- Show shared source status and scoped pin controls in farm, node and run views, with PR completion selections, persistent operation diagnostics and recovery from stale pin revisions.
- Honor HUD top/bottom placement through automatic progress and capture the painted final outcome.
- Show shared package status and collapsed diagnostics, with neutral legacy evidence and independent retained report access.
- Use shared plain run titles with two-line display and full accessible text across run and decision views.
- Keep saved reviews readable on the phone after publication closes and across app switches, with the original verdict, reviewed SHA and full report. Requested choices stay separate from confirmed publication.
- Use the shared evidence review model for claim/step navigation and bounded clips; initialize only the selected video player (ADR-062).
- Show review rounds as N/5 and disable another review when the budget is spent.
- Group delivered roadmap work separately with PR links and delivery outcome filters.
- Show shared gate prerequisite reasons and run lifecycle labels for correction, review failure and reconciliation.
- Inspect each review finding at its reviewed revision and select which finding comments to publish. Android report dialogs retain the shared recipe HUD.
- Release cuts ship production Android to Play internal and closed testing, verify both tracks, and require an explicit iOS platform.
- Preserve literal query values in phone deep links. Prepared dev leases watch source edits and clear first-run chrome; recipe sessions promptly release idle simulator runners through the provider lifecycle.
- Add a live recipe for admin people reading service-owned review workspaces.
- Use shared runner/model chips for new conversations, keep custom models behind Other model, and retain conversation-specific catalogs and profiles.

## 0.8.1 - 2026-10-11

- Compare CI decision snapshots with current PR checks and refresh without leaving the decision.
- Show local CI commands, exit codes and execution logs in gate review using the existing file viewer.
- Configure gate requests, backlog reviews, and PR execution with runner, model, effort, and WARM/COLD choices. Review sequences preserve selections and lineage; missing or ambiguous WARM context blocks submission without changing mode.
- Keep recipe HUD intent on two bounded lines through the shared display policy, with authoring warnings above 80 characters and errors above 120.
- Review a publish gate on the phone: one screen, reached from run detail and the decision workspace, shows the package, each reviewer's latest verdict, the acceptance criteria with their evidence, and the gate's actions. Approve-publish stays disabled, with the reason, while a criterion has no verdict or a latest review is not an approval, here, on the Gate tab and for worker packets; an unjudged criterion also withholds the review overrides. Hold and review requests stay available. Criterion evidence opens in the artifact viewer and swipes through that criterion's files, and the criteria header turns red while any criterion is unassessed. An action is sent for the package you confirmed and refused if the package changed meanwhile; the gate re-reads after the app reconnects, and text evidence loads at most its first 200,000 bytes.
- Choose an available candidate before using a slot decision; improvement Apply writes and validates the proposal and keeps refused changes pending.
- Portable workspace pool policies render as the configured pool and retain their runner/model defaults; machine selection narrows that pool without requiring a literal machine list in the pack.
- Terminal key bars add a runner row and your own keys. Each pane shows the extra keys of its runner, picked from a saved choice, the linked run's runner, or a single matching pane process, and otherwise only the generic keys; you can pick a runner or return to auto per pane. The Yours row holds up to 8 device-wide keys built from a palette of Shift, Alt or Ctrl arrows and Ctrl+A to Ctrl+Z, added and deleted in the terminal. Both rows send through the same terminal input calls as the generic keys.
- The recipe scripts and Metro bridge use `@farmslot/adapter-rn` and its `farmslot-adapter-rn` bin (renamed from `@farmslot/expo-recipe`); `COMPANION_EXPO_RECIPE_BIN` is now `COMPANION_ADAPTER_RN_BIN`.
- The screenshot catalog script imports `@farmslot/recipe-runner/visual-review` (renamed from `@farmslot/recipe-harness`).

## 0.8.0 - 2026-09-27

- Review a run's recipe-captured screens in Companion: open a visual-review source from the Ready Gate, move between parent, child, and related surfaces, add overall notes and colored point or area annotations by touch (select, drag or nudge, edit, remove), export the same feedback JSON as the HTML board, and send it to the originating run's worker. Sending never approves, publishes, or resolves anything, refuses finished runs and feedback over one worker message, and a failed send keeps the draft. The Ready Gate catalog recipe now nests Evidence, Diff, and Timeline under the Ready Gate.
- Backlog review rounds are static; runtime validation runs separately with QA.
- Keep the manual gateway form reachable above the iOS keyboard on the connection screen.
- Install the iOS dev client on a simulator with a simulator build and `simctl install`, so a booted simulator listed by `devicectl` no longer takes the code-signed device path. Like `expo run:ios`, the simulator path generates the native project when it is missing and starts Metro (the managed session) when none is answering; it also boots the device if needed and rejects extra Expo arguments.
- Show assessed and proven acceptance criteria separately, matching Command Center.

## 0.7.0 - 2026-09-20

- Static review runs show live task progress, with expandable child checklists under their parent steps.
- Run detail shows acceptance criteria, verdicts and evidence, including criteria awaiting a verdict and unreadable-ledger errors.
- Unpaired gateways keep Settings accessible, with QR pairing first and manual URL/token entry available.

## 0.6.0 - 2026-09-16

- Display configured review workspaces, separate review and farm QA profile requests, expose QA in run filters, and show PR publication status with retry controls. Keep repair policies limited to runtime slots.
- The PR dashboard takes the gateway's refreshed list from `pr.list.updated`, shows a gateway-side refresh failure as the list error, and the Refresh button asks the gateway to re-read GitHub.
- Continue native conversations from Co-Pilot and worker runs with streamed history, tool and permission details, approvals, custom question answers and turn controls; preserve focused drafts through reconnect and keep the existing terminal option.
- Choose native runner configurations, resume saved conversations, and expand unavailable-node diagnostics when needed.
- Add persistent PR monitors, review/QA requests, rule attention, device push enrollment and publication-policy controls, with gateway-owned actions and drafts preserved across reconnects.

## 0.5.0 - 2026-09-08

- feat(posture): Run Detail says when a gate-parked run is being restored into a different slot than it was parked from and names both, so an operator does not attach to a slot a successor now holds.
- feat(runs): Run Detail shows one compact line when a run is waiting on a fleet-scoped resource claim — the capability, the claim, the place in line, and the run holding it while it is queued, and that the claim is granted and waiting on its provider once it is this run's.
- feat(posture): Run Detail posture rows show the device each capability lease actually resolved to, so a re-targeted validation is not read as running on the slot's configured device.
- feat(runs): a run parked with `free-slot` shows its parked state, the slot handed back to dispatch, the preserved branch, and the restore target on Run Detail, and the decision workspace says that answering the gate restores the run into that slot first or shows the typed refusal standing against it. The freed slot is described as released by this run rather than free now, a park that failed partway says whether the gate is answerable or owes a restore, and the Slot line drops the restore implication once the run is terminal.
- feat(runs): offer the four resource-posture choices with the Gateway's effect preview when resolving a human gate, and show a compact retained, warm, stopped, failed posture summary on Run Detail.
- feat(notifications): add configurable decision and monitor-violation alerts with independent sound and haptic controls.
- fix(runs): hide Replay on a force-completed run; the gateway rejects those replays.
- fix(recipes): keep the native recipe HUD visible without hiding the app's accessibility tree from live UI actions.
- fix(review): use one swipeable Before/After evidence component across review, run, family, gate, diff, and artifact surfaces.
- fix(recipes): expose a named native-input recipe command for repeatable keyboard and navigation validation.
- fix(recipes): declare native Back, Escape, Enter, and Return key presses in the shipped Companion action manifest.
- fix(review): share the project badge color mapping with Command Center so projects remain visually consistent across clients.
- fix(copilot): replace the chat and idea composer with the persistent Co-Pilot tmux terminal, land active runs on Timeline, preserve contextual drafts, and render step inputs and outputs as readable fields.
- fix(review): show full run titles and summaries, color-code projects, collapse singleton family hierarchy, and surface the active pipeline detail and elapsed time directly in the review queue.
- fix(family): replace long-scroll workspace navigation with persistent tabs and one compact, icon-backed screen header shared across run, slot, family, gate, and retrospective surfaces.
- fix(review): show per-step checklist timing inside each review round.
- fix(review): keep run evidence in shared tabs, add a conditional Gate tab for blockers, review history, freshness, and actions, open reports on demand in the Markdown viewer, and present reviews as rounds separated from worker fixes.
- fix(connection): retry the first foreground decision sync before warning, and ignore failures from superseded connections.

## 0.4.1 - 2026-08-11

- fix(notifications): recognize monitor budget violations while keeping them non-actionable for Companion push notifications (MANUAL-000096).
- fix(connection): keep clean production installs on the pairing screen by rejecting an empty gateway URL before constructing a WebSocket.
- fix(review): expose shared workspace filters on the Review tab and replace its simulated filter modal with the native form-sheet route used by the rest of Companion.

## 0.4.0 - 2026-08-10

- feat(companion): add mobile Roadmap and Backlog detail workspaces, edit complete backlog dispatch parameters before launch, render attached specs, and expose review-attempt history with per-generation reviewed and fix diffs.
- feat(companion): use native form-sheet routes for workspace filters and backlog creation, add a scoped mobile backlog launcher, and make Slot/Terminal/Diff and Run Evidence/Diff/Timeline/Files persistent tabbed workspaces with single-purpose content instead of duplicated progress or artifact surfaces.
- fix(pairing): reject mixed-code multi-address QRs before exchanging any credential.
- fix(pairing): exchange a multi-address QR once so every imported profile shares one revocable device credential.
- chore(deps): upgrade Companion to Expo SDK 57 / React Native 0.86 (expo@57.0.10, aligned expo-\* modules via `expo install --fix`).
- feat(review): show the shared repeat-review generation and reviewer-session chain in run details.
- chore: store-screenshot demo PR data carries the new `skipped` CI check-summary count (protocol `PRStatus.checkSummary` gained the field).
- Route production Android submit to Play internal testing until the first production store release exists.

## 0.3.0 - 2026-08-06

- fix(sync): trust complete run-decision projections, coalesce fallback reconciliation for malformed or incomplete retrospective events, and offer an explicit retry for decision sync timeouts
- fix(ux-catalog): model Review, Terminals, Advanced, and Settings as sibling bottom-tab roots in the generated navigation map
- feat(companion): generate recipe-derived, optionally focused UX review boards with a typed navigation map, hierarchical Ready Gate subscreens, overall notes, and normalized point or area annotations
- feat(companion): add a LAN-proven backlog capture sheet plus an offline iOS/Android UX catalog for the main workspaces, run packages, and decision gates
- feat(companion): add a resettable dev-only continuous-gesture proof surface and one target-parameterized recipe with repeatable before/after evidence
- fix(workflows): reuse shared decision actions and surface active independent-review/fix work in run details instead of a premature publication gate
- feat(companion): add foreground-aware gateway liveness, mixed-version fallback, bounded profile validation, explicit slot-derived Metro configuration, and recoverable connection-profile UX
- fix(companion): a slow Metro cold boot no longer latches its port into permanent prepare failure. The readiness marker is only written on success, so a boot that outran the wait left Metro running and unmarked, and every later attempt refused it as "unknown or different slot configuration" with the recovery kill unreachable. Our own unconfirmed session is now replaced, a timed-out boot is stopped instead of orphaned, and the wait is 120s and overridable via `METRO_READY_TIMEOUT_SECS`. A Metro this script did not start is still left alone
- Align embedded recipes and actions with the strict Action Manifest v1 contract
- Migrate embedded automation recipes and recipe UI terminology to parameterized, composable Recipe v1 documents
- feat: run filters render the renamed `update-branch` branch-maintenance flow (was `merge-main`), and normalize a legacy persisted `merge-main` filter selection to `update-branch` on load so the saved filter still matches runs
- Add an executable native settings recipe using the slot-assigned simulator and keep warm Metro services alive after profile preparation
- Add passive UI observation handling to the Companion recipe bridge
- Add Enter to Companion tmux shortcuts and a native terminal history view toggle
- Enable pinch zoom, pan, and double-tap reset in Companion fullscreen image viewers
- fix: pairing WebSocket failures on LAN gateway URLs explain when the gateway must listen on all interfaces
- Add quick idea capture in the companion copilot flow
- Render interactive operator packets on run detail with artifact anchors and auth-aware artifact links
- Wire local Google Play service account symlink for non-interactive EAS Android submit
- Normalize duplicate imports so the repository-wide import hygiene rule can cover Companion

## 0.2.0 - 2026-07-03

- Add a What's New modal on app launch when release-cut notes exist for a newer companion version.
- Recipe proof HUD now renders above native modal presentations on iOS by wrapping it in `react-native-screens` `FullWindowOverlay` when available; falls back to the root view (occluded by native modals) when the dependency is absent.
- Show app version, variant, and native build on Settings for demos.
