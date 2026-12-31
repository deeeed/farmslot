# Changelog

All notable changes to `@farmslot/mobile` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.21.0 - 2026-12-31

- Check Now in Settings waits for both the OTA and the app store check, stays visibly busy while they run, and ends with a notice at the bottom of the screen: no update, a newer store version, an update ready to restart, or a failed check.
- The update card in Settings shows when updates were last checked.
- Added an experimental native terminal, off by default, in Settings → Features. It draws live terminals with Ghostty's engine instead of a web view. It needs a native build that includes it; other builds keep the web terminal.
- Voice dictation now shows a live mirrored wave while recording. It follows quiet, normal and loud speech, and rests on a flat line when you pause.
- You can now dictate into prose fields, not only the chat composer: the Home command bar, answers and notes on cards, queued follow-ups, the first message of a new chat, review and acceptance reasons, visual review notes, backlog titles and notes, Quick Ask prompts, and the reason for taking control of a device. Tap the microphone next to the field, then Transcribe. The text is added to what you typed, and nothing is sent.
- Only one of these fields, the chat composer, the image annotator and audio attachments records at a time. Starting dictation elsewhere stops the one before and transcribes it into the field or chat it belongs to. The terminal's voice recorder is separate.
- Bind sign-ins, device video included, to a key in the Secure Enclave or Android Keystore, so a copied session token no longer connects. This needs a new app build; older builds keep signing in as before.
- Switch gateway from the header of every main tab except Settings. The pill shows the current gateway and its connection status.
- Fixed terminals that could not render without internet access. The terminal engine now ships inside the app instead of loading from a public CDN, so terminals work offline and on tailnet-only phones.
- Fixed the chat jumping back to the newest message while you read or answer something further up. It follows new output again only when you scroll back to the end or tap Latest.
- Fixed unsent card answers being lost when the card scrolls out of view: choices, typed answers, notes, dispatch fields, visual pins and answers to a runner's questions stay until you send or dismiss them.

## 0.20.0 - 2026-12-30

- Add a native H.264 player for device video on iOS 17.4 and later and on Android 8 and later. It is off in this version, so device video still plays in the web player.
- Show which player runs the live video on the device stage, and why when it is a fallback.
- Fixed voice recordings being lost when the gateway could not be reached. A recording is now kept on the phone, through failed uploads, conversation switches and app restarts, until its message is delivered or you tap Discard. This covers conversations, the terminal's voice composer and dictation in the image annotator.
- Stop & Send now shows the voice message in the conversation at once and frees the composer. The message shows its progress and can be played back.
- A gateway that restarts during an upload is retried automatically after 1 and 2.5 seconds. If it stays unreachable, the message offers Retry Gateway, Transcribe Locally and Discard. A phone set to on-device voice never uploads a waiting recording.
- A recording that ends because you leave the screen or the app is kept instead of deleted, and waits for you to transcribe or discard it.
- Added TinyASR as an on-device speech-to-text model for dictation and voice instructions: a 34 MB download that takes 38.6 MB on the phone. It is the recommended model and the default when you have not chosen one; a Whisper, Qwen3 or Gateway choice you saved is kept.
- Dictation can now be cancelled while it is being transcribed. With TinyASR this also stops the transcription instead of letting it finish in the background.
- Voice model settings no longer let you switch or reset a model while a test is running, so a result always belongs to the model shown.
- Stream and control devices that no slot uses, with a notice that they are unmanaged.
- Boot an idle simulator from the device view, and take control without a warning when no run would stop.
- Show how many slots share a device and plain device states.
- Hide quality and tool buttons for a device that has no live picture.
- Show a session's open and newest PR first in pills and linked work.
- Voice recordings show their upload percentage, and dictation spells the names of your repositories, branches, nodes and slots.
- Voice settings show the speech-to-text model of the gateway.
- Fixed the floating Co-Pilot button on iOS: tapping it opens its sheet again instead of showing nothing and blocking every touch.
- The floating button now hides while an iOS filter or backlog form sheet is open, where its own sheet cannot open.
- Fixed bottom sheets on iOS, including Co-Pilot and Lead Mode, that sometimes opened with nothing for VoiceOver to read.
- An open run keeps its harness profile, grade and review workspace details when a newer compact list row arrives.

## 0.19.0 - 2026-12-29

- Your own chat messages stand out with an accent fill, border and `You` badge. Messages from other sessions and watches move to the left with a `From <sender>` or `Watch · <kind>` badge instead of `You`.
- Assistant replies in session chat read as plain text, without a box around them.
- When a newer Farmslot release is out for your phone, a small banner says so and opens the store. Dismiss it and it stays away until the next release.
- Settings shows whether a newer app version is available next to the OTA update controls, and Check Now looks for both.
- First launch opens a short intro with a guided gateway connection: scan the QR, paste a pairing link, or enter an address and test it. The camera now opens only when you ask for it.
- Try a read-only preview with sample data before pairing. Reopen the intro from Settings → Connection & Sources.
- Evals lists show the newest first, and follow the date order of an opened link (`evalSort=oldest`).
- Evals shows the tags of datasets and cases, and can filter both lists by tag.
- An Evals link that skips the LLM judge now launches unjudged trials from Companion too, and the launch sheet says so.
- Evals shows live trials by case or by batch, with what changed on each relaunch, folding and a jump to any case. Long lists scroll without rendering every trial.
- "Live matrix" and "Scorecards" are now "Cases" and "By setup", each with a line that says what it shows.
- The slot timeline opens the published pull request, and a resolved gate says how it was resolved instead of naming a file.
- The visual evidence reminder goes away once the gate is resolved or the pull request is published.
- The run pipeline scrolls to its active step, clear of the floating button.
- The publish button reads "Attest and publish PR" when publishing also records your attestation.
- Mask subscription emails and show which Antigravity model pool is cooling.
- Show how many banked resets each subscription account has.
- Rate-limited chats show a banner with Resume at reset, Switch account and Dismiss. Settings can resume them automatically; it is off by default.
- The gateway connection is compressed on iPhone, and small messages are compressed on Android too (next store build).
- Control Center, Face ID, banners and the app switcher no longer drop the gateway connection.
- Publish gate buttons no longer flash off and on while the fleet updates.
- When publish is withheld, the gate says why right above its buttons on every tab.
- A lone extra gate action such as Hold shows directly instead of behind More actions.
- Adopt a PR that is already published on GitHub from the publish gate, with its URL, head SHA and your reason.
- Dispatch queue cards show the project, flow, runner, model, effort, slot, priority and status as badges, with a readable title and the reason an item waits.
- The queue banner shows each waiting item's project color, flow, title and slot or model.
- Run cards show the model beside the runner, and the Runs screen shows its counts once.
- The Devices screen says a missing device tool "is not installed on this host" instead of showing the raw shell error.
- Run cards and run detail show eval trials as `EVAL · DEV`, `EVAL · BUG`, `EVAL · QA` or `EVAL · REVIEW`, in the same colors as Command Center.
- Send any number of messages in a row: each shows as "Sending…" in the queued strip and goes out in order. One whose delivery is unconfirmed has its own Retry and Dismiss, and the rest continue.
- Blind review trials show as `EVAL · REVIEW` in family evidence.

## 0.18.0 - 2026-12-28

- Refresh What's New and the App Store release notes for 0.18.0.
- Start version 0.18.0, which needs a new install from the store. Phones on 0.17.0 no longer receive updates made for the new native modules.
- Update the app to the latest Expo SDK 58 and React Native 0.88.2 fixes, including navigation, notifications, updates and audio recording. This needs a new app build.
- Drops now load through `drop.list`; artifact links and copied viewer URLs always use `/drops/<slug-or-id>`.
- Sessions shows Chat sessions as a Tree, by Repo, by PR / Work, or Flat, with an inline search backed by `native.session.search`. Session cards show child-lane counts and linked PR and ticket chips.
- Conversations get a `+ Link` sheet that shows links saved from any client, attaches PR, ticket (with an optional URL), run and drop links, removes manual ones and dismisses auto-attached ones. Runs and drops open in the app.
- The Terminals tab now lists chats, runs, leads and the Co-Pilot's work from the same workbench as Command Center, with filters for All, Needs you, Runs, Chats, Tmux and Holding device. Large lists load more rows on request.
- Shared links keep the filter, grouping, search, selected session and details tab between Command Center and the phone.
- Each row has a details control that shows the session's checklist, acceptance criteria, pipeline, children, device leases, diff and pull requests without leaving the list.
- Tmux panes moved out of All into their own Tmux filter; pinned panes still show in both.
- Operators, who may list runs but not read the workbench, see their runs in Sessions too and search them with the same `state:`, `ticket:` and other terms; other people's runs stay redacted there.
- Review's filters now include outcome and family, and a link's finished-only view and sort order apply, so a run link from Command Center shows the same runs in the same order.
- Showing closed sessions is part of the link, and one filter choice is one step Back.
- A link to a run's file opens that file, not just the list of files, and from the recipe run the link names.
- Run list and Sessions links saved in Drops keep their filters and selection, and a selected run opens the run instead of a terminal.
- A pinned run that belongs to someone else no longer shows its title or opens in Sessions, and one that is not among the loaded runs shows as its run id.
- A file link saved in Drops opens that file, and a Command Center link to a report in a saved evidence snapshot keeps the snapshot.
- The Runs search box shows and edits the search a link carries, and also finds runs by slot, linked ticket and outcome.
- Searching under Tmux never shows rows left over from All.
- A Sessions link to a selected run opens the Runs filter for an operator, who may not read its details, instead of an access message, and an operator who owns no chats sees their runs without a chats error.
- Devices (Advanced → Devices) lists every host's simulators, emulators and phones with their state, lease, waiters and quarantine reason, and can retry cleaning a quarantined device.
- Open a device to watch it live, take control, tap and drag on it, and use its tools. If the phone cannot play live video, it shows one snapshot a second and says why.
- Device badges, refusals and tools follow the same rules as Command Center.
- Open Chat for organization members, who have no farm access.
- Settings shows a Subscriptions & Weekly Quota section with 5h and weekly windows for every host and provider seat.
- Show the pinned commits of review eval cases, launch them from Evals, and say that proof and review cases run without fix rounds.
- Show the checklist and finding counts of review arms in Scorecards and trial comparison, and the reviewed commits on live eval runs.
- Internal: the app passes its bundled conversation runtime to the shared resource cache; behavior is unchanged.
- Tap the chat header's liveness pill to open Live activity: running tools with their command, elapsed time and output tail, open approvals and questions, queued follow-ups and why they wait, and the session's active watches. The pill also shows a compact count such as `2 active · 1 watch`.
- Interrupt the turn, steer a queued follow-up, or cancel a watch from the sheet. Watches refresh on the gateway's push event; gateways without watch support show none.
- Display inline live session cost (`$0.42` exact or `~$0.42` estimated) in the Companion Chat header via `NativeSessionCostPill`, respecting streaming-delta screen-meta gating and hiding local-free or unavailable sessions.
- Chat: an open card stays clickable when you reply in free text or a worker's queued message arrives; only a later card asking the same thing replaces it, and only that card.
- Chat inline code naming exactly one other session (a distinctive name or its ID) now opens that session's chat when tapped.
- Upgrade Companion `NativeSkillsButton` with a dedicated searchable `NativeSkillsSheet` displaying skill descriptions, source badges, per-row Run with optional arguments, and multi-select turn/session load actions.
- Add a Usage & cost screen, opened from Advanced: billed spend, API-equivalent value, tokens, cache hit rate and failed spend against the previous window, the billing split, a timeline, and spend by project, model, run, seat, role and flow.
- Switch between Cost and Ops, pick 24h, 7d, 30d or all time, and filter by project. Shared `#analytics` links open the same view on the phone.
- Settings, attachments, screen capture, changed files, Skills, Live Plan, terminal keys, window picker, Sources and read-status details now open as the same bottom sheet: drag it down, tap outside or press Back to close.
- Bottom sheets slide out when you close them instead of vanishing, and close at once with Reduce Motion on.
- Fix "What's New" inside Updates, Diagnostics & About: the sheet closes first, then the notes open.
- The floating Quick Actions button hides while any of these sheets is open.
- Add a shared UI-thread `<BottomSheet>` primitive supporting `overlay` and `modal` presentations with 1:1 grabber/header drag, nested scroll pull-to-dismiss, drag-bound backdrop fade, 60% / 88% detent snapping, light haptics, Android back handling, and OS reduced-motion support.
- Migrate Slot Inspector, Co-Pilot overlay, Compact Quick Actions, Cards, Context Meter, Linked Work, and Reason sheets onto `<BottomSheet>`.
- Auto-hide the floating Quick Actions FAB whenever any `<BottomSheet>` is open and restore it once all sheets close.
- Devices: the title collapses as you scroll, and search plus State, Kind, Platform and Host chips narrow the fleet, with one tap to clear them.
- Devices: quarantined, in-use and running devices and phones come first on each host; hosts fold, and idle shut-down simulators sit behind "Show N shutdown simulators".
- Devices: denser cards show physical or simulator, state and holder at a glance, and no longer repeat the host name.
- Devices: at large text sizes slot and holder labels wrap in full, and a device panel scrolls, also while you control the device, so Retry clean and the controls stay reachable.
- Large titles now sit above the search and filter bar on Sessions, Review, Fleet, Inbox and Devices, and fade into the compact header as you scroll.
- The search and filter bar snaps fully open or hidden when a drag or fling ends, stays open while search is focused or has text, and a search icon in the compact header reopens it and focuses search.
- Sessions search is a taller, higher-contrast field with an accent ring on focus.
- Sessions search now also narrows the Watchlist and the pinned Co-Pilot card, and hides the Watchlist header when nothing watched matches.
- Drops, Pull Requests, Usage & cost, Fleet health, Backlog, Roadmap, Dispatch queue, Plans and PR monitoring use the same collapsible header, and Roadmap search gets the collapsible search bar.
- Add `scripts/release/publish-apk-release.sh` to publish an exact EAS APK build as a `companion-v*` GitHub Release asset (`farmslot-companion.apk`) tagged at the build's commit, dry-run by default.
- Document Companion download options in the README: GitHub Releases APK, Google Play testing, and TestFlight access.
- Render `.html` and `.htm` files opened from chat as a sandboxed page with a Rendered / Raw toggle: no scripts, no file access and the shared artifact CSP. Tapped web and `farmslot://` links open as in chat; relative (including `../`), `~/` and `file://` links open the file they name in the native viewer, resolved against the file the gateway returned. From a workspace or home page, links that leave that folder, including bare `/` paths, stay blocked.
- Chats use the full width of the screen: the colored outline bar on the right edge is gone.
- A small Jump button shows while you scroll a chat and fades away when you stop. It opens the same navigator as the outline button in the header.
- The session outline is now a full-screen page. Drag its track to preview any event with its time and text, then let go to jump there, or tap the track and press Jump. Bookmarks, Words and Chapters are on the same page, and choosing an entry closes it.
- Add the `pair-via-deeplink` recipe: pairs Companion from a deep link over Tailscale `wss://` and LAN `ws://` with no QR scan, and checks that reused and expired codes are refused.
- Notices and errors now appear as themed toasts at the top of the screen that hide on their own, or on a tap or swipe.
- Confirmations and multi-choice prompts now open as a themed bottom sheet, show one at a time, and draw above any open sheet or viewer.
- Compress the Sessions sub-bar to two rows with a search bar, inline filter/group sheet trigger, and quick `Tree`, `Repo`, `PR / Work`, and `Flat` switching so more sessions fit on mobile screens.
- Make `Repo` and `PR / Work` group headers and `Tree` parent rows with children collapsible with chevron indicators, active/total counts, and attention badges.
- Add a tighter single-line compact row density for `Flat` mode and default `Hide idle shells` on in tmux pane views with a one-tap reveal pill showing the hidden idle count.
- Refresh the App Store and Google Play listings with new screenshots of Home, approvals, chat, runs and proof.
- `release.sh --store-metadata` checks both listings against store limits and prints the upload command. Uploading needs `--execute`.
- `release.sh --update-only` publishes one over-the-air update to iOS and Android without a native build.
- Companion opens on Progress Home: decisions that need your call, answered in place; active work that opens the Work Inspector; and the Ideas queue (Captured, Refining, Ready, Dispatched) with Refine in chat and Promote to dispatch. Opening it starts no session.
- The Home command bar sends plain messages to your lead, turns Jira keys and GitHub pull request links into a Multi-Ticket Dispatch sheet, and saves `/idea` text to the Ideas queue.
- Lead Mode on Home chooses who gets your messages (Built-in Co-Pilot, Pinned Session or Off) and is shared with Command Center.
- A Fleet Health pill on Home opens a sheet with nodes, slots, host skew, model quotas and safe actions.
- Settings: choose the Default Session Interface (Farmslot Chat or CLI Terminal) shared with Command Center and the CLI.
- Fleet machine headers show a `DISK` badge with the free space when a node is under 100 GB (warning) or 50 GB (critical), and Ask Co-Pilot includes the disk alert.
- Open shared drop links from chat and Markdown files in the authenticated Drops viewer.
- Show Markdown drops as native formatted markdown with a Rendered/Raw toggle and Retry on load errors, instead of raw text in a WebView.
- A Markdown drop republished with the same slug shows its newest revision; bytes that do not match the shown revision are never displayed under its title.
- Show the plan guide and a "Draft with Co-Pilot" button on the Plan screen.
- Keep the Live Plan title and Close button below the status bar.
- Add a `No recipes` choice to each arm on the Evals launch sheet. It is unavailable with proof cases and says why.
- Eval runs show their source PR title, case link, Jira key, recipe arm and a BLIND badge in the run list, run detail and family view, and search finds them by PR number, title, Jira key or arm.
- Run Detail shows an operator-only Eval reference card on eval runs, with the same reference, commits, dataset, Skills source, harness and comparison eligibility as Command Center.
- Eval family ids read `experiment-1a2b3c4d` instead of `experime…`.
- New Evals screen, opened from Advanced or Runs: browse and launch saved datasets, follow live trials and compare scorecards.
- A Command Center plan link opens in Evals with its picked cases and arms, or says what only Command Center can launch.
- Evals: search and filter chips on the live matrix, datasets and Scorecards, in a bar that slides away while you scroll down.
- Evals: Scorecards show the trials this gateway ran, and stay usable when the benchmark archive is unavailable.
- Gate Review AC cards with a recorded clip but no Before/After capture now play that clip inline, confined to its window, instead of two empty "No qualified capture" slots; only one inline video player is active at a time.
- Before/After videos are tappable to play inline instead of a static VIDEO box.
- AC card headings no longer repeat the AC id (`AC-1: AC-1: ...`).
- Open absolute file links at their referenced line and manage external preview folders in Settings.
- Add a `Gateway + N/M Nodes` health pill to Fleet and a Fleet health screen with node cards, filters, recent incidents and pull-to-refresh.
- Show host-level ephemeral repair worktrees on Fleet machine sections with PR jump and a guarded Prune action.
- Session health no longer warns that a large session log risks a host crash: the log is shown as a plain size with what it costs, disk space and host startup time, and is flagged from 512 MB instead of 50 MB.
- Session cards show one `N drops` chip instead of a chip per drop; Linked Work rows show each drop's label, kind badge and age, falling back to its slug or short id when the drop is gone or past the drop list.
- Fold links to expired drops away below the live ones in Linked work, and show readable titles for unnamed drops.
- The Linked work sheet now opens on its list with the newest links first, type filter chips with counts, and a search field above the scrolling rows.
- Adding a link moved from the bottom of the list to a `+ Add` form under the header, and Remove shows only while `Edit` is on.
- The Live Plan sheet matches Command Center: CI counts and review rounds, In Flight work grouped by repo, the PR that unblocks each follow-up, one-tap PR and chat jumps, open decision cards, and sessions closed today.
- Run the live pulse dots as one loop on the native animated driver instead of a Reanimated loop, so a busy JS thread does not delay the next pulse. The Reanimated loop committed the whole shadow tree from the UI thread on every frame (371 ms of every second on an idle Sessions list on a Pixel 6a), and opening a long streaming conversation then aborted the app with a Fabric commit failure. The fixed build opened the same conversation without the abort, with no UI-thread commits while idle. With the system Reduce Motion setting on, the dots stay static.
- Compact the queued follow-ups strip: one `Queued (N)` header with `Steer all (N)`, one-line tap-to-expand rows, and delivery status only when it is not the default.
- Redesign Settings as a hub: a `Search settings` bar that jumps to individual controls, a compact connection row when connected, and five categories with live summaries. Settings links and setting cards still open the right category and highlight the exact control.
- Jump in chat opens on about ten highlights spread over the session, with their type and time. Tap All to see every bookmark and filter by type.
- The track beside the list marks only the highlights, or the chapter starts on the Chapters tab.
- Long sessions without model-written titles show about ten chapters instead of one per message.
- Bookmarks no longer list runs of tool calls.
- Sessions cards show a chat's Observable Work progress, with badges for an open decision and a verified pass.
- Tap the progress strip in an open chat to see its named steps and their live status.
- New chat has an "Observable work" switch that asks the agent to report its steps.
- The active step under a chat's header opens the Work Inspector: steps, proofs, Git and pull requests, and decisions with session health.
- Folder and PDF links show a short "open it in Command Center" message instead of a blank file.
- The chat header badge reads `Cards: N open` while decision cards wait for an answer, and the cards sheet splits **Open** decisions (Handle and inline Dismiss) from **Past** cards with what was chosen and its status.
- A card answered on another device is locked in the transcript too.
- Runners that steer only by interrupting show "Interrupt & send" as the secondary action, with Queue first.
- The pair-via-deeplink recipe opens the dev client on Metro first and waits until the Companion app's own CDP target has loaded its bundle, reaches the gateway at its `localhost` profile, and checks the app connected over an exact invited URL. A full simulator launch proof still needs a simulator with the Companion dev build and a TLS gateway.
- Interrupted iOS simulator recipe runs clean up only what their lease provably owns: the lease records the recipe and its agent-device state dir (the recipe runner's `FARMSLOT_AGENT_DEVICE_STATE_DIR` contract), and cleanup stops a daemon that appeared in that dir during the run plus the XCTest runners descended from it or the recipe. Runners of other daemons, orphans and anything under a lease without that record keep running. Dry, Android and Metro runs take no lease, and a lease whose recipe still runs is refused.
- Make `Plan` the single planning entry on the Advanced screen while preserving `/backlog/[id]`, `/roadmap/[id]`, and `/backlog/create` entity routes.
- Default `PlanScreen` to the `Graph` segment, remove the fleet-wide active slot pill wall from the header strip, and surface live node status pills on work graph cards.
- Plan graphs now show session nodes with their role, live state and the dependencies they wait on or unblock, with one-tap jumps to the session, run or slot.
- Plan graphs show AFK goal budget status (slots in flight, spend, duration) and let you set caps, activate a draft goal with its typed phrase and digest, or pause it.
- Conversations get a Plan button that opens a Live Plan sheet for the session: Needs your call, In flight, Dependencies & up next, and Shipped today, all live and tappable.
- A Skills chip in the conversation header lists the session's skills and adds them to this turn or keeps them loaded for the rest of the session.
- The Co-Pilot badge in the chat picker and the Co-Pilot overlay title use the configured display name.
- The Plan AFK switch is gone: AFK now reads ON only while a graph's gateway goal is active, and the banner names that graph and its failure policy.
- Co-Pilot settings include a persona editor for the display name and pinned startup skills.
- Plan graph cards add Dismiss and a confirmed Delete, with an explicit Force retry when the gateway refuses because runs are still executing, plus a "Clear stale/settled" action.
- Plan graph nodes now use the same titles, session details and run/slot targets as Command Center, and a linked node stays highlighted when you open a plan from the Live Plan.
- The AFK goal form keeps the PR-monitor hand-off setting, clears the typed approval phrase when the caps change, and notes when approved caps still apply to a pending draft.
- The Live Plan sheet reopens from links and Back via the shared `livePlan` view state, and PR rows open the pull request.
- "Keep for session" skills now send as a separate message without touching your unsent draft or attachments; when the session cannot take it, the skills are added to the draft instead.
- Copied chat links keep `livePlan=open`, so the Live Plan sheet reopens from a shared link.
- Render pinned Co-Pilot Lead custom cards in `PlanScreen` via `PlanLeadCards` reusing `NativeInteractiveCard` / `NativeVisualCard` with live refresh, persisted receipt states, and rollover-safe Co-Pilot replies.
- Keep one row per session with exact unique counts in Companion Sessions `Repo` view, render an accessible `+N repos` badge for multi-repo sessions, and show a `+N PRs` stack indicator in `PR / Work` view.
- Settings links from Co-Pilot cards scroll to the matching setting and highlight it. Settings that exist only in Command Center open the nearest section.
- Show runs that wait for a busy slot as Queued, without an attention badge, and keep the slot picker and abort in run detail.
- Leave failed prepares hidden behind a newer retry out of the Runs screen's active package count, so it matches the rows shown and Command Center.
- Recipe runs no longer trigger Fast Refresh in a development build of the app.
- Sessions whose log passes 50 MB show its size in the chat alert with a **Roll over** button, which starts a fresh session with a short handover, closes the old one without deleting its log, and opens the new one.
- Open a run's Evidence tab with its screenshots, videos and before/after pairs; each opens in the viewer.
- Move the eval reference, worker conversations, resource posture and cost below the evidence, and fold the cost to one line.
- List a run's written reports as compact links instead of document tiles, and wrap workspace shortcuts so none is cut off at the screen edge.
- Open a capture of the task folder itself rather than an attempt's file of the same name, and keep pinned links to the captures of their snapshot.
- List captures first in the gate card of a slot workspace.
- Separate Running, Failed and All runs and preview queued dispatches in Runs and Slot View.
- Show usage, cost and copyable IDs in the Session details sheet.
- Runs tab and family shortcuts list recent eval runs by date with product runs instead of below them, matching Command Center.
- Grouped Runs rows keep the selected Oldest or Duration order across families.
- The conversation header is now two rows: the nav bar shows the session name with provider icon, model and node, plus star and details icons (details hold the full session ID, runner, model, node and Connection). Below it, one scrollable row holds status, display mode, context, Cards, Links, Plan and Skills.
- The session health strip starts as a quiet pill for mild warnings on compacting sessions, and Snooze keeps it collapsed for the session until it turns critical.
- Hand over, the strip text and the pill open a sheet that explains the metrics, why the banner appeared and what handing over does, with Copy brief & start new session, Compact context and Snooze actions.
- Read and copy a session's original prompt at any time from Jump in chat and from Session details.
- Jump to the start of a long session in one short load, or load all of its history with live progress and Cancel.
- Show why earlier messages did not load in Jump in chat, with Retry.
- Native conversations show the same session growth banner with Compact now, Hand over to fresh session (brief copied to the clipboard) and dismiss-for-turn.
- Shared links to a recipe artifact open it in the run's evidence, also when the run has no slot.
- Render provisional live cost badges and explicit unavailable notices in `RunCostCard` from the shared `@farmslot/review-dispatch` run cost summary.
- Sync the Watching list and Quick Asks with Command Center. Items already saved on the phone are carried over.
- Show slots pinned in Command Center in the Watching list.
- Keep personal preferences in sync after the app returns from the background, and for accounts without farm access.
- Show preference proposals from Co-Pilot as a card with the current and proposed value, Apply, Undo and Show in Settings.
- Change a chat's model or effort from its header between turns
- Continue a chat in another runner from the Replace session sheet
- Start a chat in a new worktree, with an optional base and branch
- Restore a turn's files from the chat, and undo the restore
- Queued items in Plan and the dispatch queue open for editing: change the label, priority, allowed or pinned slot, publication reviews and sources without removing the item.
- Sources for a dispatch accept a full commit as well as a pushed branch.
- Older messages load as you scroll up, and what you read stays in place. The Saved output screen is gone.
- A rail beside the chat marks prompts, plans, requests and errors; tap or drag it to jump. The Outline sheet lists bookmarks, chapters and the most used words.
- Surface standalone native sessions waiting for approval or input in Companion Workers (`Chat` waiting badge) and Inbox (`Waiting Chat Sessions` banner) separate from Co-Pilot.
- The Work Inspector shows the project of a session without a slot, opens its files, diffs and a slot of that project from `Git & PRs`, and lists attached Drops apart from the checks of the node, also under the pull request they are about.
- Add 0-slot PR monitoring status, lazy worktree footprint and Prune, Move to Long-Term Monitoring, and Escalate to Full Slot parity in Companion `#prs`, and project monitored PRs onto Companion `#plan`.
- Align Companion interactive card counts, Cards sheet, and transcript receipts with shared `queuedCardReplyReceipts` and `applyQueuedCardReplies` projections for host-queued replies and same-id reissues.
- A refused touch says why the picture cannot be trusted for input, with the macOS Accessibility steps when that grant is missing.
- Long-press a chat message to reply to it; the next message quotes it. Copy moves to a button on the message, and both are VoiceOver actions.
- Pastes of 6 or more lines, or 400 or more characters, become a "Pasted text" chip in the chat composer, with a preview, Paste inline and Remove.
- Choice cards now say which question still needs an answer when submit is disabled.
- Reformatted source and evidence notes to the repository Prettier style; no behavior change.
- Tapping a stuck-session push opens that native session.
- Redesign the native session health warning into a compact single-line dismissible strip (`Hand over`, optional `Compact`, `Dismiss`) that collapses on dismiss (including critical alerts) into a tappable red or amber pill showing the primary metric.
- Reconnect to the gateway quietly: saved data, the open chat, its draft and the keyboard stay as they were, and one "Gateway offline · Reconnecting…" notice appears only after five seconds.
- Keep Settings, Sessions and the empty states of the other tabs unchanged during a short drop.
- Progress Home tests wait for the Work Inspector to load, so they no longer fail on a busy CI machine.
- Back from a conversation returns to the screen that opened it. The slot and run workspaces no longer jump to Fleet or Runs, and a conversation opened from a link has Home behind it, including when the link starts the app.
- What's New after an update lists only the changes that are new to you. Older changes no longer come back with every update.
- What's New lists the most recent changes first, and opening it from Settings puts the latest update's changes at the top.
- You can send more messages while the agent runs a command. A steered or queued message no longer locks the composer until the command or the turn ends.
- Your own queued messages are listed above the composer with the others, each with its Edit, Steer and Cancel actions. Text the host gives back goes in front of what you are typing instead of replacing it.
- Scrolling the Review list no longer slides run cards sideways: only a deliberate left swipe reveals Archive.
- Close an open Archive action with a tap on the card, a right swipe or a scroll; only one card stays open at a time.
- A running chat no longer jumps while you read it: scrolling up during a run is no longer pulled back to the end by the next streamed token, and the conversation stays at its end when the bars around it (live activity, read status, subagents) appear or resize.
- The live activity pill keeps its line through a dropped connection, showing "Offline" with the last known elapsed time, instead of disappearing and shifting the chat.
- Chat inline code links a relative path only when the session's workspace file list includes it, so paths from another repository stay plain code instead of opening "Not found in this workspace".
- A file that cannot be found now says which folder the session works in.
- Family evidence names eval candidate runs by carrier flow (`EVAL · QA`), matching Command Center.
- Rename **Roll over** to **Replace session**, which starts a fresh session and closes this one, and **Hand over** to **Copy handover brief**, which leaves this one open.
- Large chats on slow links get 45 seconds to open instead of 15.
- Fleet no longer counts every slot of a machine that is unhealthy or low on disk as an issue; the alert stays on the machine header. Disabled slots are no longer issues unless they are missing from the pool, and a running blind trial no longer makes its busy slot one.
- Fleet no longer counts ready slots whose simulator, emulator, or dev server is simply off as issues. Dispatch still takes them and boots what they need. A failed probe, including `sim:FAIL`, `emu:FAIL`, and dev server `FAIL`, still counts.
- In the slot inspector, a probe that reads `OFF` is now grey, not red.
- The Instructions card labels launch text as appended by Farmslot, not as the runner's system prompt.
- The native ACP proof script runs against `antigravity`; the `claude-acp` runner it used is gone.
- Home shows the dispatches still waiting for a slot and opens the dispatch queue.
- Work Inspector tests wait for the sheet to load, so they no longer fail on a busy CI machine.
- Connection and change-coalescing tests run on a test clock, so a busy machine no longer fails them.
- Align Companion Runs tab list selection with Command Center by collapsing superseded failed `prepare` attempts under newer visible passing family siblings while keeping them visible for search queries.
- Make backticked `farmslot://view/#drops?drop=...` URLs tappable in Companion markdown while keeping fenced code, existing markdown links, and non-drop inline code untouched.
- Long-running or costly sessions with healthy context no longer show the `Replace session` banner. A growing session log shows a small pill, with `Replace session` in its details.
- Work Inspector: the title of a selected past unit is readable in dark mode.
- Acceptance criteria proven only by tests or a scripted probe no longer read "Proven in app". The bridge status smoke recipe no longer claims proof.
- Opening an active run, or its slot from the Fleet tab, no longer pins the workspace to decision evidence when the run has none, so its recipe runs show.
- Fix evidence screens falling back to the baseline recipe run instead of the latest valid attempt.
- Compare by AC shows one proof card or one compact line instead of empty Before/After slots, and thumbnails for captures not linked to a criterion.
- Start the output review's acceptance panel collapsed when Compare by AC already lists the criteria.
- A finished work unit shrinks to a small `Work · Done` chip once the chat moves on. The Work Inspector lists the chat's past units and opens any of them.
- Sessions search hides closed sessions unless Show closed is on or the query says `state:closed`, lists title matches first, and shows which field matched when the title does not.
- Home cards open each decision instead of answering it, and Home and Inbox name what opens, such as "Open run to review".
- Review promotion, Open roadmap and Revise with runner on a roadmap request now open the roadmap item and say where to promote it or choose a runner; before, they removed the request.
- Decision cards answered, dispatched or dismissed in Command Center now close here right away, and yours close there. A Dismiss made offline is sent when the chat reconnects.
- Display warm review incremental `+$delta` alongside cumulative chain totals in `RunCostCard` and `ReviewHistoryPanel`.
- The Work Inspector opened from Home has an `Open chat` button that goes straight to that session's chat.
- Lower mobile `ResourceCacheOwner` `maxInactiveEntries` to `25` and prune expired entries from notification deduplication maps once they exceed 200 entries.
- Reduce Companion JS-thread work during active native streaming (fast turn-usage signatures, stable transcript header memoization, incremental screen metadata gating, and throttled streaming markdown rendering) and narrow coarse store subscriptions across Run Detail, GlobalFilterCoordinator, Fleet, and Inbox.

## 0.17.0 - 2026-12-09

- Recognize `agy`, `cursor-agent`, `pi`, `grok`, and `opencode` tmux panes as active agent panes in live tmux worker listings.
- Add Expo Router `+native-intent.tsx` handler to open Desktop `farmslot://view/#...` links directly on the matching Companion screen with sanitized parameters and safe fallback, and prevent tab-focus handlers from clobbering active global `projects`/`machines` filters with stale per-tab snapshots.
- Replace ambiguous user-facing `"Native"` chrome with compact `"Chat"` / `"chat"` labels and a monochrome `chatbubble-outline` glyph across Sessions filters/headers/badges, Co-Pilot, and Conversation headers, keeping `"Farmslot Chat"` in explanatory hints, empty states, and settings prose.
- Add a live active-subagent header badge, focus-aware composer progress tray showing model, activity phase, and elapsed duration, and per-subagent resolved/inherited model details in the Session Analytics sheet.
- Request `view: 'summary'` on `run.list` reads and coalesce `resource.changed` WebSocket bursts in `GatewayClient` while preserving wire ordering.
- Isolate per-field `ViewStateProvider` / `useViewChoice` subscriptions, batch streaming `XtermTerminalView` / `WorkerTerminalScreen` / `RecipeRunControls` output, virtualize `MobileDiffViewer` lines with memoized rows, isolate the 15s PR freshness clock with memoized `PRCard`, and replace coarse store subscriptions with `useShallow` selectors.
- Eliminate streaming chat re-render storms by memoizing `<Stack.Screen>` options, stabilizing conversation controller actions and terminal keybar callbacks, retaining structurally unchanged work/analytics state, and lazily mounting closed modals and pickers.
- Add a reusable Metro CDP Hermes page-by-page profiler recipe (`yarn recipe:run:perf:cdp`) with per-page flamegraphs, JS-stall/RPC budgets, and dev-only passive RPC payload telemetry.

## 0.16.0 - 2026-12-08

- Remove orphaned `use-terminal-control-keys` and `useConnectedRefresh` modules and prune unused pure-JS/dev dependencies (`@gorhom/bottom-sheet`, `@types/mdast`) without touching native modules.
- feat(companion): add 1-tap live slot screenshot capture from the Unified Slot View (composer, HUD, and Slot inspector) straight into `ImageAnnotatorModal` with direct attach-and-send, draft handoff, and inline unavailable fallback actions.
- Promote unified `Plan` (`Queue` | `Graph` | `Ideas`) to a first-class Companion tab with the Slot Multiplexer Strip, AFK Mode switch, AFK Digest card, and 1-tap restore/open actions for 0-slot parked runs (zero native dependencies; ships via OTA).
- Wire centralized feature flags (`Co-Pilot`, `Co-Pilot Overlay`, `Drops`) into Companion via a persisted Zustand store (`farmslot:feature-flags:v1`) with Settings switches and reset-to-defaults, hiding disabled tabs/surfaces and falling back to a lightweight Compact Quick Actions sheet when Co-Pilot Overlay is disabled.
- Upgrade Companion Clipboard with kind and lane/source filter pills, search, artifact cards (`HTML`/`SVG`/`MD`/`IMG` badges, tags, attribution, Copy link), and an in-app sandboxed WebView artifact viewer modal without adding native dependencies.
- Add direct Open / Go action to `ClipBanner` and explicit Open / Open in app + Copy actions on `ClipboardScreen` link cards, with safe in-app routing for allowlisted Farmslot deep links (including Command Center `#slot` / `#run` hash links and pre-filled Co-Pilot draft handoffs without auto-sending).
- Add UI-thread Reanimated collapsible headers, compact header-integrated filter pills, and scroll-away filter strips across Review, Sessions, Plan, Fleet, and Inbox; virtualize Plan on FlashList with a sticky segment bar, add `getItemType` and row memoization across core lists, and switch FilterBar/Settings to atomic Zustand selectors (zero native deps; ships via OTA).
- Automatically show a delta-aware What's New modal after Companion OTA updates using bundle-embedded `.changes/*.md` notes (suppressing silent hotfixes with no new items), and add a What's New button in Settings → OTA Updates to view current OTA and native release notes anytime.
- Improve Companion responsiveness with zero native dependencies: enable `react-native-screens` freezing (`enableFreeze(true)` + `freezeOnBlur`), focus-gate Plan and PR queries and `LivePulseDot` loops, split `NativeRunCollections` per-store emits and narrow tab/run/conversation Zustand selectors, debounce filter source sync and conversation draft writes, defer search filtering with `useDeferredValue`, diff tmux watchlist writes, and mount `FleetRecoveryControl` dialogs on demand.
- Optimize Companion streaming, rendering, and timer overhead with zero native dependencies: replace the JS remark AST pass in `markdownInlineFileLinks` with a linear O(N) scanner, memoize `EnrichedMarkdownText` props, stabilize `NativeConversationScreen` `FlashList` `renderItem` via refs + lightweight `extraData`, defer `extractConversationArtifacts` and closed modal subtrees, switch `useResourceQuery` snapshots to side-effect-free `cache.peek()`, lazy-load `SlotWorkspaceScreen` historical evidence queries and focus-gate live queries, consolidate per-card 1s timers onto focus/AppState-aware `useSharedClock`, and move floating quick-actions FAB dragging onto the UI thread with Reanimated `Gesture.Pan()`.
- Unify Companion around a slot-centric, conversation-first view (`/workspace/slot/[slotId]`): keep the active agent conversation (`Farmslot Chat` or `CLI Terminal`, with a header mode toggle when both exist) predominant, sit a slim 1-line collapsible `SlotRunHud` (phase, step progress, recorded `$` spend, `Evidence` chip, conditional single-row Blocked / Needs Decision alert, and idle `Start Run` bar) on top, and expose Evidence (with 1-tap Annotate), Gate, Diff, Files, Timeline, and Slot Controls inside a slide-up `SlotInspectorSheet` overlay without losing conversation context. Active slot-bound run cards now open the unified slot view seamlessly while completed and detached runs retain `/workspace/run/[runId]`.
- Add universal single-image visual annotator modal (`ImageAnnotatorModal`) reusing `AnnotationCanvas` and `AnnotationInspector` with optional gateway voice dictation, wired to one-tap "Annotate" actions on Native Chat / Co-Pilot composer image attachments and Evidence Review / MediaViewer screenshots (supporting composer draft insertion, worker `terminal.send`, Co-Pilot draft handoff, and clipboard copy).
- Polish Companion visual design and micro-interactions: soften theme radii (`sm`/`md`/`lg`), add subtle translucent card borders and `tabular-nums` typography, introduce Reanimated sliding `SegmentedControl`, `ScalePressable`, and `LivePulseDot` primitives, upgrade tab bar icons with filter-scoped live Review/Plan badges and haptic feedback, add swipe-to-archive on archivable run cards, and slim native conversation chrome with an animated Jump to latest pill.
- Add configurable contextual Quick Asks across Co-Pilot (overlay and full view), Native Sessions, and Terminal Workers, backed by a persisted Zustand store (`farmslot:quick-asks:v1`) and a Quick Asks manager in Settings.
- Upgrade the floating quick-actions button into a Smart Co-Pilot Overlay sheet (`CopilotOverlaySheet`) with automatic live screen context attachment, screen-aware quick-ask chips, embedded live Co-Pilot conversation with interactive cards, 1-tap full-screen expansion, and long-press voice-listening mode.
- Add expandable folder/file directory tree, live multi-term search, file-type filters, key-file shortcuts, and Expand all / Collapse all controls across the Slot Inspector `Files` tab and the Run `Files` screen (Tree default with optional Grid toggle), powered by `@farmslot/protocol/artifact-tree`.
- Refresh Companion app icons (`production`, `preview`, `development`), Android adaptive foreground icons, splash backgrounds, and Google Play Store graphics with the unified Farmslot Monolith F brand identity.
- Add memoized OTA-safe `NativeSessionOriginCard` rendering a collapsible top-of-transcript "Started with" opening prompt banner (when evicted from the active window) and optional "Instructions" disclosure, plus backwards-compatible lazy opening-prompt resolution for older gateways.
- Add in-place queued follow-up editing (`TextInput` with Save/Cancel and inline conflict error feedback) and a `Steer all (N)` queue header bar when 2+ follow-ups are queued in Companion native conversations, with graceful fallback on older hosts and zero native dependency changes.
- Add `NativeQueuedFollowUpsStrip` to the Companion native conversation composer using shared `@farmslot/protocol/native-session-models/queued-followups` helpers so prompts queued from other clients show their real preview with tap-to-expand full text, origin/attachment chips, truncation notice, and Steer/Cancel actions.
- Upgrade Companion native conversation context pill and modal sheet to display live session cost, cache efficiency, token breakdown, compaction savings, and subagent analytics from `@farmslot/protocol` with zero native dependency changes.
- Render a live session liveness & staleness indicator pill (`native-conversation-liveness`) in Companion's native conversation header using `@farmslot/protocol`'s `summarizeNativeSessionLiveness` / `deriveNativeSessionLivenessFromSummary` and the shared `useSharedClock` 10-second cadence.
- Surface discovered skills and runner-advertised slash commands in the native conversation slash-command bar and route `/compact` natively when supported by the active runner.
- Add canonical `/drops` route and rename Companion's Drops screen, Advanced menu entry, live toast banner, and link parser (`clip-link`) to **Drops** while keeping `/clipboard` and `/clips/:slug` links working cleanly with zero native dependency changes.
- Hide the Runner configuration card in native conversation setup when no custom runner profiles exist and the node default account is active, while keeping it visible whenever profiles exist or a specific profile is selected.
- Surface custom native session names on Companion native session cards and headers and allow `native.session.rename` in native workspace access.
- Upgrade Companion notifications with per-category routing, Watchlist-only focus mode, Snooze/DND pills, direct run/decision deep-linking for decision alerts, live Co-Pilot reply and interactive card notifications, and a dedicated Notifications Settings section with test alert delivery.
- Unify Steer + Queue across all interruptible runners with 1-tap Steer on queued messages, show a live quiet-mode activity pill below assistant replies when post-reply tools continue running, and add confirmed Run Archive actions on Run Detail and Active Runs cards.
- Overhaul Companion Settings with a collapsible large-title header, live gateway status hero card (`LivePulseDot`, version pill, and 1-tap What's New), auto-surfaced inline setup when disconnected or signed out, grouped inline Daily Preferences (attention alerts, voice dictation engine selector, terminal prefix), and on-demand `SettingsSheetModal` sheets for gateway profiles/auth, local voice ASR models, and updates/diagnostics/about.
- Upgrade Companion evidence and visual review with interactive Before/After Curtain Wipe and 1-tap Blink compare modes, an AC-First Story Strip with live verified counts, 1-tap "Annotate & Steer" from fullscreen media and compare modals, and a sticky bottom Decision Action Dock on Decision and Gate Review screens.
- Upgrade Companion diff review with per-file viewed checkmarks, reviewed progress pill with auto-advance, a searchable bottom file-switcher sheet (`DiffFileSheetModal`), automatic collapse for lockfiles/snapshots/generated files, and tap-a-line copy or Co-Pilot handoff (`Ask Agent`).
- Add one-thumb contextual quick-steer chips (`NativeQuickSteerBar`), a self-ticking live activity pill (`NativeLiveActivityPill`), and tactile voice dictation polish (tabular timer numerals, spring pressables with haptics, and hold-to-talk start) to Companion native conversations.
- Add UI-thread scroll-to-top/bottom controls (`ScrollJumpControls`) and tap-header-to-top across Companion long lists, overhaul Fleet with a live summary strip, inline search, status filter chips, collapsible disabled slots, and quick Run/Chat/Terminal actions (plus inline search on Review and Inbox), and upgrade live/recipe screen capture and `ImageAnnotatorModal` into a full-screen edge-to-edge visual steering workflow available across run conversations and Run Detail.
- Default active slot-bound runs on `SlotWorkspaceScreen` to an orchestrator-first `SlotTimelineOverview` (pipeline progress, active task checklist, stage-aware 1-tap Review/Talk actions, gate status, evidence preview, and spend) with a 3-way `Timeline | Chat | Terminal` header switcher and `?mode=chat|terminal` deep-link support, and add a persisted unified Watchlist (`useWatchlistStore`) for 1-tap pinning and jumping directly into talking to watched runs, native sessions, and tmux workers across Review, Sessions, Slot Workspace, Run Detail, and Native Conversation.
- Add shared Zustand Companion OTA update state, throttled foreground-resume (3 min) and active periodic (15 min) polling in `AppUpdatesMonitor` across all non-screenshot workspaces (without auto-reloading during active sessions), a global non-blocking `AppUpdateBanner` with 1-tap Restart and snooze, Settings tab update badges, and inline Settings hero `Check update` / `Restart to update` actions.
- Fix Companion Co-Pilot overlay crash when mounted outside a screen navigator (`useSafeIsFocused`, `useSafeFocusEffect`, `LocalViewStateProvider`, and `CopilotOverlayErrorBoundary`), restore touch/scroll handling inside `<Modal>` with `<GestureHandlerRootView>` and a sibling backdrop, and style the overlay as a translucent floating glass modal card.
- Fold automatic bypass approvals, checklist plans, file-change summaries, and routine turn-completed banners in quiet and standard native chat modes while keeping denials, answers, proposals, and non-routine turn outcomes visible.
- Unify Companion's native markdown view URL parameter from `nativeFileMarkdown` to `nativeMarkdownView` to match Command Center UI and the shared protocol contract.
- Delegate duplicated formatters (`formatBytes`, `formatDuration`, `formatPreciseDuration`, `compareSemver`, `isVersionNewer`), native session UI models (artifacts, slash commands, display mode, streaming), recipe runner UI options, configuration reads, and unified diff parsing to shared `@farmslot/protocol` subpath exports.
- Delegate `t3/shared/{path,fileLinks,markdownLinks}.ts` and `lib/{run-resource-posture,run-posture-gate}.ts` domain logic to shared `@farmslot/protocol/t3-links` and `@farmslot/protocol/run-posture` subpath exports.
- refactor(companion): decompose `apps/companion/src/app/(tabs)/settings.tsx` (1,447 → 22 LOC) into a thin route wrapper and cohesive `<= 400 LOC` modules under `apps/companion/src/features/settings/` (storage adapter, focused voice/microphone/gateway/screen controllers, section components, modals, and shared styles) with strict behavior preservation.
- refactor(companion): decompose `DecisionWorkspaceScreen.tsx` (2,088 → 298 LOC) and `decision-workspace-panels.tsx` (1,027 → 14 LOC) into pure model/route helpers, focused controller hooks, and dedicated UI section/modal components under `apps/companion/src/features/decision-workspace/` with behavioral parity and unit tests.
- refactor(companion): decompose `slot-workspace-panels.tsx` (3,534 → 39 LOC compatibility barrel) into focused `<= 450 LOC` panel components and navigation/state helpers under `apps/companion/src/features/slot-workspace/components/` with behavioral parity and all functions `<= 120 LOC` / `CC <= 25`.
- refactor(companion): decompose `use-native-conversation-controller.ts` (1,489 → 304 LOC) into focused streaming, draft persistence, attachment staging, interactive card receipt, action mutation, lifecycle, and pure helper/view-model modules under `apps/companion/src/features/native-conversation/` with behavioral parity and unit tests.
- Delegate interactive card summary/seeding, execution plan filtering/labels, decision type labels, ops-dock sorting, and native run progress view-model logic to shared `@farmslot/protocol` and `@farmslot/review-dispatch` helpers.
- Extract terminal watchlist `AsyncStorage` persistence out of `app/(tabs)/workers.tsx` into `lib/terminal-watchlist-storage.ts`, driving `companion-route-no-async-storage` layer-boundary violations from 1 to 0.
- refactor(companion): decompose `NativeConversationScreen.tsx` (1,838 → 125 LOC) into cohesive, memoized header, session launcher, FlashList transcript, composer/controls, resume footer, and focused transcript/capture/composer/meta hook modules under `apps/companion/src/features/native-conversation/` while preserving full UX and test parity.
- refactor(companion): decompose `apps/companion/src/app/(tabs)/runs.tsx` (2,031 → 10 LOC) into a thin route entry and modular hooks, components, and styles under `apps/companion/src/features/runs/` with behavioral parity.
- refactor(companion): decompose `apps/companion/src/app/(tabs)/workers.tsx` (1,420 → 10 LOC) into a thin route entry and modular hooks, memoized leaf cards, and split styles under `apps/companion/src/features/workers/` with conditional run/fleet watchlist subscriptions; memoize `ArtifactImage`, `ArtifactCard`, `VideoPlayer`, and `ComparisonCard` and stabilize image/video styles and handlers; and prune unused pure-JS markdown dependencies (`remark-gfm`, `remark-parse`, `unified`) with zero native dependency changes.
- refactor(companion): Wave 9B-2 decompose `family-workspace-panels.tsx` (2,588 → 37 LOC compatibility barrel) into focused `<= 290 LOC` acyclic panel modules with `React.memo` on leaf cards/rows/primitives under `apps/companion/src/features/family-workspace/components/` and all functions `<= 120 LOC` / `CC <= 25`.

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
