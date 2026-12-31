# Changelog

All notable changes to `@farmslot/command-center-ui` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.44.0 - 2026-12-31

- The run page of a lead-driven run shows whose turn it is, its turn and steer counts, the changes since it started, review findings, drops from its worker, and how it was closed.
- Import a project pack from Git or an archive at `#import`. You see its commits, scripts and files before anything is installed, then follow each step live.
- An empty farm shows "Import a farm" on Home, Fleet and Runs. Fleet says "No slots configured" instead of waiting forever.
- Fleet and Runs show "Farm update" when a pack has a newer version.
- The project page in Settings shows where a project came from, checks for updates, reviews them, switches automatic checks and the pack's own updater, and exports the project.
- Runtime capabilities show whether each Mac's screen can be used, what blocks it and which run holds it, with buttons to install the driver, allow one run and stop computer use at once.
- Show image thumbnails and file chips on queued messages, from this browser or another client, and open each in a preview with its name, type, size and a download.
- The chat composer has one microphone button for voice dictation. Its tooltip names the engine and the shortcut, and it turns into Stop while recording. Choose On device or Gateway in Settings → Chat composer.
- Start and stop voice dictation with `Cmd+Option+V` (`Ctrl+Alt+V` elsewhere), also while typing. Rebind it in Settings → Keyboard Shortcuts.
- Choose the microphone for voice dictation in Settings → Chat composer. While the chosen one is not connected, the system default records.
- Dictate into text fields outside the chat composer: the custom answers and notes of cards, queued message edits, review and decision reasons, PR comments, drop notes, and the prompts of plans, the session launcher, roadmap, backlog, quick asks, Co-Pilot instructions and the work graph quick drop. Press the microphone in the corner of the field, watch the waveform, then transcribe or cancel. Only one field or chat records at a time: starting another keeps what the first one heard, for you to transcribe or discard.
- Settings → Chat composer has a Test microphone button. It names the microphone that really opens, shows its live level, says when it hears only silence, and records a short clip to play back.
- A failed voice recording names the microphone it was recorded with and links to the microphone settings.
- While you record a voice message, the bar draws what the microphone hears as a moving waveform. After 2.5 seconds of silence it says "No sound heard", so a muted or virtual microphone shows at once.
- Dictate in English without a gateway speech service: TinyASR transcribes in the browser after one 35 MB model download, which is checked against a pinned SHA-256 and kept across reloads.
- When the gateway also has speech-to-text, choose On device or Gateway beside Mic or in Settings. The choice is saved in the browser, and Gateway stays first until you choose.
- Download, test and delete the English model in Settings → Chat composer.
- Stream and control devices that no slot uses, with a notice that they are unmanaged.
- Boot an idle simulator from the device view, and take control without a warning when no run would stop.
- Show how many slots share a device and plain device states.
- Over HTTPS or on localhost, a sign-in is bound to a key this browser cannot export, so a copied session token no longer connects. Existing sessions are bound on their next refresh.
- Compare up to three live trials of one eval case from the live matrix or from the case itself, in the same workbench as archived benchmark trials.
- Compared diffs are highlighted, with a file filter, the shared "hide tests" toggle and a unified or split layout. Diff-of-diffs and the exported HTML report colour added and removed lines.
- The new Evidence tab shows each compared trial's screenshots and videos, its proof of every acceptance criterion and its review findings side by side.
- The comparison scorecard covers outcome, efficiency, code footprint and configuration, each against a baseline you can choose.
- Evals lists sort by date: choose "Newest first" (the default) or "Oldest first" on the live matrix, archived trials, datasets, their cases and a case's live trials. The choice stays in the link.
- Eval datasets and cases show their tags. Click one to filter the list by it, or edit them in place on a dataset or an open case.
- The `Domain` field is gone from eval case provenance. Use a tag instead.
- Saving the provenance or tags of an eval case no longer undoes a change someone else made to it meanwhile, and the page always shows what was saved.
- Evals datasets load their live trial counts and import marks with one `eval.dataset.list` read instead of one read per dataset. Against an older gateway each dataset is still read on its own.
- Evals views show the newest known cases of a dataset, whether the list or the dataset's own read brought them, and a listed dataset opens without a connection.
- Evals Datasets has a Cases list that shows every stored case once, with the datasets that hold it, its live trials from all of them, and a direct launch. Its trials open in place beside the list.
- Datasets and cases filter by whether they have live trials. `Hide empty & superseded` leaves unused and replaced datasets out of the list, and a count brings them back.
- Evals Launch can skip the LLM judge. Those trials are labeled `Unjudged (no LLM judge)` and never count as the same arm as a judged one.
- An eval case shows its pull request, Jira ticket, base and merge commits as links under its title, with its domain, split, cohort and merge date. They can be edited there and never reach a worker.
- Eval cases switch from a `Case X of Y` list between Previous and Next, and `Launch trial` opens Launch with only that case picked.
- The worker prompt of an eval case is formatted and has a Copy button. Its intake stays closed when nothing was stored.
- Live trials of an eval case show side by side with their status, duration, turns and cost against a baseline you can pin, and link to Run details and the diff.
- Cases imported from past runs keep the pull request, commits and Jira ticket their run recorded.
- Evals Results shows live trials by case, with every rerun of a task in order and what changed on each relaunch. Switch to "By batch" for the previous grouping; the choice and the folded groups stay in the link.
- Long live lists render only the rows near the viewport. Fold a case, fold them all, or jump straight to one.
- "Live matrix" and "Scorecards" are now "Cases" and "By setup", each with a line that says what it shows.
- The publication gate button reads "Attest and publish PR" when publishing also records your attestation.
- Every Evals view shows the same runner, model and effort badge as Runs, with a chip for the slot or a harness that differs from its runner. Task profiles and recipe arms are badges too.
- A live scorecard opens its trials in the right panel, where each trial opens as run details and trials of one case can be compared, across scorecards too. Picked trials stay picked in the list, so a phone can compare across scorecards as well.
- An exported comparison names a dataset only when every compared trial was launched from it.
- A live trial of an eval case opens its run details and diff in the right panel, with a way back to the case.
- Live scorecards show done, active and failed trials as pills, and count unreviewed trials apart from the pass rate. On narrow screens each scorecard is a card.
- Area and size filters stand with the benchmark archive, which is all they narrow.
- The Evals guide starts closed on a gateway that already has datasets or trials. `? Guide` opens it.
- The top bar shows the gateway's name and connection status. Click it to switch gateway, open one in a new window (Desktop), or manage the saved ones.
- Add Settings → Subscriptions with quota pace, login health and usage per account, opened with `Mod+U`.
- Mask account emails by default and shorten the per-machine quota rows to the window closest to its limit.
- Show banked resets and their expiry in Settings → Subscriptions, with a confirmed **Use reset** action for Codex accounts.
- Rate-limited chats show a banner with Resume at reset, Switch account and Dismiss. Settings can resume them automatically; it is off by default.
- Show skeletons while views, chats, slots and workspace files load over a slow link. Views that were still loading used to be blank.
- Cache the app's files in a service worker for browser users, so reloads start without waiting for the network. It leaves `/ws`, `/api/*`, sign-in and media alone, and Desktop does not use it.
- Pause and resume eval groups from Plan, Backlog & Queue. Queued cells stay listed while paused.
- Adopt a published PR from the publish gate or a held run: enter the PR URL, the reviewed commit and a reason. It needs a person's sign-in. A held review result is accepted at the same time, which closes the run; the form says so first.
- The lightbox, comparison view and evidence strips title each screenshot with its intent, outcome, step number and duration, below the image.
- `agent-previews/*.webp` copies no longer repeat a screenshot that is already in the list.
- Show a session's open and newest PR first in pills and linked work.
- A dictated recording appears at once and is kept until its text is in your message. If the gateway cannot be reached, play it, retry the gateway, transcribe it on this device or discard it, also after a reload.
- Dictation shows the upload percentage and the words as the gateway recognizes them, and spells the names of your repositories, branches, nodes and slots.
- The Mic button is now Voice. A microphone that does not open explains the cause and how to fix it, with Try again and Dismiss.
- Voice settings show the speech-to-text model of the gateway.
- Press Enter, Cmd+Enter or Ctrl+Enter in a chat card's text field to send the card's main action.
- Checklist steps in Slot View's Task tab open when clicked and stay open as the worker goes on. Folders and filters open beside them stay as they were too.
- Step progress in Run details lists every step whenever it is open, also while the worker fixes a review, instead of only the current one.
- Long runner and model names wrap inside their card in Run details.
- Back and Forward (`Cmd+[`, `Cmd+]`, `Alt+Left`, `Alt+Right`) move one screen at a time: opening a panel, step or folder no longer adds a stop. In the Desktop app `Cmd+[` and `Cmd+]` also work on keyboards that have no bracket key, and on Dvorak in both.
- In Slot View the chat docked `Left` or `Right` has a full-height column of its own, outside the files and the editor. Terminal, Task and Problems stay in a panel below the editor that opens, closes and resizes separately. Docked `Bottom`, the chat is a tab of that panel as before.
- Runner names in the runner badge, and the `EVAL` and `BLIND` markers, are readable on every row: at least 4.5:1 contrast for every runner.
- Dispatch queue rows show the project, flow, runner, model, effort and slot as the same badges Runs and Evals use.
- The compact queue above Runs can be minimized to a short summary, and opens minimized when it has more than three items.
- The Devices page says a missing device tool "is not installed on this host" instead of showing the raw shell error.
- Eval badges use the colors of regular flow badges: `EVAL · QA` is teal for QA and proof trials, `EVAL · REVIEW` is cyan, and `EVAL · DEV` and `EVAL · BUG` match `DEV` and `BUG`.
- A terminal no longer resizes the shared tmux session when the layout shifts by less than a text row, and no longer re-renders when its tmux windows did not change.
- The chat composer no longer shows the "An earlier generation has an unconfirmed outcome" notice after a resume.
- The running count beside Runs in the sidebar is white on a deeper accent fill, so it is easier to read.
- Upcoming Work keeps its rows in place while queued items are retried. It shows the gateway's reason for a wait, and `Starting...` with priority and remove disabled while an item starts.
- Upcoming Work no longer flashes its saved-queue notice, which moved the rows, on every queue update. The notice still shows when the queue cannot be refreshed.
- Send any number of messages in a row: each shows as "Sending…" in the queued strip and goes out in order. One whose delivery is unconfirmed has its own Retry and Dismiss, and the rest continue.
- The Pinned Workspaces "stale" notice is now a small pill in the section's header, so the cards no longer jump. It waits 10 seconds instead of one.
- Blind review trials show as `EVAL · REVIEW` in Runs, run detail, compare and family views, not as the flow that carries them.
- The recording viewer marks every step on the scrubber: click a bookmark, or use Previous step and Next step, to jump to it.
- A subtitle over the video shows the running step and whether it passed; the Subtitles button hides it.
- Where several steps share one spot on the scrubber, a click lists them to choose from. A tall phone recording is no longer cut off at the top on a desktop. On a phone the viewer's header scrolls away, so the picture, subtitle and bookmarks fit on screen.
- Space activates a viewer button reached with the keyboard instead of toggling playback.
- Open Command Center with about 17 kB less compressed JavaScript: the step bar of pinned runs and four chat, plan and fleet data modules now load when first needed.
- Evals and Runs no longer time out on a farm with more than 1,000 live runs. Opening them and `Refresh runs` read a version list and compact rows of the runs that changed, where they used to read every run in full each time.
- Lists show every live run, not only the newest 1,000.

## 0.43.0 - 2026-12-28

- Add review cases to the Evals launch form and the dataset editor, with base and head commits, and show finding counts beside each result package.
- Show the checklist and finding counts of review arms in Scorecards and trial comparison, and the reviewed commits on live eval runs.
- Your own chat messages stand out with an accent fill, border and `You` badge. Messages from other sessions and watches move to the left with a `From <sender>` or `Watch · <kind>` badge instead of `You`.
- Assistant replies in session chat read as plain text, without a box around them.
- Add a `No recipes` choice to each arm on the Evals launch form. It is unavailable with proof cases and says why.
- Evals: datasets, live trials, scorecard trials and Launch case previews open beside their list, as on Runs. One press switches between them; Close details, Escape, or Back to list on a phone returns to the list where you left it.
- Evals: an open dataset lists its cases for one-press switching, and a scorecard trial of the same change can be added to the open comparison from its row.
- Evals search and filters stay in reach while a list scrolls, fold away with **Hide filters**, and keep the table headers in view below them.
- Saved datasets and their cases show how many live trials ran on them, matched by dataset or by repository, pull request and profile. A count opens those trials in the live matrix, with a way back to the dataset. Archived benchmark trials are counted apart.
- A short guide explains the three steps of the Evals page. Dismiss it once, and open it again with **? Guide**.
- **Import from past runs** lists the targets of past live trials that no dataset holds yet and saves the ones you pick as cases of a new or existing dataset. A target that recorded no problem text says so instead of being saved.
- Evals: search and filters on the live matrix, datasets, dataset cases and Scorecards.
- Evals: Scorecards show the trials this gateway ran, and stay usable when the benchmark archive is unavailable.
- Save several gateways by name and switch between them in one click from the connection popover, the sign-in screen or the connect screen. Each gateway keeps its own sign-in and open panes.
- A connect link to another gateway no longer presents the previous gateway's saved token to it, and file and media requests go straight to the selected gateway instead of the one serving the page.
- `#plan` keeps the plan list on screen and opens the selected plan's board beside it, with Close details, Escape and Open full; phones show the board alone with Back to list.
- Opening a parked, queued or step run from `#plan` shows it beside the plan instead of leaving the page.
- Raw text has syntax highlighting in the Drops page, the drop preview beside Chat, the Raw tab of Markdown drops, and run recipe evidence.
- A `Prettify` button indents JSON, JSON Lines, HTML and XML for reading. Turn it off to see the original text again.
- Slot View is one view with files, editor and chat side by side. The `IDE | Chat` switch is gone, and old `layout=chat` links open the one view.
- Dock the slot's chat panel on the left, right or bottom. The side and its size survive a reload.
- Keep the chat panel and its rail on screen beside a wide app sidebar, including on `tab=diff` links.
- Open every file link of a slot's chat in the slot's editor. The chat no longer has a second `Files` drawer there; Session Detail, Runs and Sessions keep theirs.
- Upcoming Work items open with a click or the Edit button. Change the label, priority, allowed or pinned slot, publication reviews and sources in place instead of removing the item and queuing it again.
- The editor shows what was fixed when the item was queued, says why an item cannot be edited, and keeps your draft when the gateway refuses a change or the item changes meanwhile.
- Sources for a dispatch accept a full commit as well as a pushed branch.
- The chat composer no longer scrolls sideways on narrow screens: control tooltips stay inside it.
- Mermaid diagrams: the separate renderer no longer bundles the code highlighter and protocol package, which makes the built UI about 11 MB smaller.
- Sidebar shortcuts now follow the sidebar order: Cmd+1 opens Home, Cmd+2 Fleet, and so on to Cmd+9 for Evals. In a browser tab, use Option+1 to Option+9.

## 0.42.0 - 2026-12-27

- Add lazy `#sessions` master-detail workbench UI behind the `sessionsWorkbench` setting covering all five row archetypes (`native-chat`, `run`, `terminal`, `lead`, `copilot`), `Run.origin` tree nesting, read-only capability lease strip, URL parameter round-trips, and foreign-principal redaction.
- Runs moved into Sessions: the sidebar has one Sessions entry, with a Run list link to the runs and an All sessions link back. Old `#runs` links open the run list with their filters and selected run, and `#run/<id>` pages are unchanged. The count of active runs stays in the activity bar.
- Choosing Run under All now shows the Runs filter of the Sessions workbench.
- Saved Sessions links with a search or grouping keep opening the workbench, also after you clear them, and a copied run-list link shows the same address as the list itself.
- A link to a Sessions workbench view opens the workbench for an admin even if they never turned it on, and Back returns to the view before it. The setting stays as it was, and Classic view goes back to the terminals.
- Operators no longer see the Workbench button or open the workbench from a saved setting: only admins can read it.
- Back while a Sessions search is being typed no longer brings that search back.
- A failed outcome chosen under All no longer unfolds retried prepares under Active.
- Answer approvals, questions, simple run decisions and device cleanups from the `#sessions` workbench, link tmux panes to a chat, and attach a checklist that starts with the chat's next resume.
- `#devices` is now a device hub: every simulator, emulator and phone with its lease holder, queue and quarantine state, a 15 FPS grid, and one 60 FPS focus view
- You can take control of a device from the browser with touch, scroll and typing; the dialog says that it pauses the run and that its proofs need a full replay
- Device tools boot, shut down, rotate, install a pinned build, open links, set permissions and location, and take screenshots
- Quarantined devices show the reason and a "Clean and return to service" button
- Sessions that hold or queue a device have a Device tab, and the device can float over the page while you chat
- Live device pictures come back by themselves after the gateway connection drops
- "Add stream" puts a slot's browser or other stream on the device wall, and the wall says when its eight streams are in use
- `<stream-feed>` subscribes with stream protocol v2 and a `tier` property (default `grid`), decodes both `0xDF` and `0xDE` frames, and shows the effective tier; the device grid requests `focus` for a single-pane layout.
- The H.264 decoder reconfigures atomically on keyframes carrying a new SPS+PPS pair (rotation, tier switches), ignores callbacks from superseded decoders, uses capture timestamps in microseconds, and when its queue backs up it skips to the next keyframe and requests an IDR (gateway catch-up replays are decoded in full).
- `<stream-feed>` exposes a `streamStats` getter (presented FPS/frames, decoded frames, dropped deltas, decoder errors/configs, time to first frame, size, effective tier, protocol version). FPS counts frames actually painted.
- Offer **Sign in with GitHub** first when the gateway supports it, and link a GitHub account from the account menu or Settings.
- Show each person's own pull requests under **Mine** on a gateway with GitHub sign-in. PRs you took over now follow you to every browser; the page asks whose they are when a browser kept some from before.
- Show organization members their own workspace: pull requests they can read on GitHub, their review requests, their machines, and pairing for their own devices.
- Let team owners accept or decline members' review requests on the Pull Requests page.
- Add your own machine from My machines. Administrators approve, refuse or remove members' machines on the Fleet page.
- Rework `#analytics` into Cost and Ops tabs: range presets and custom dates, multi-project filter with drill-down, KPI deltas, billing-mode timeline, billing and cache split, project, model and seat tables, expandable top runs, and CSV/JSON export.
- Runner rows in Setup show host-level quota windows as bars with resets, including Antigravity Gemini and Claude/GPT pools, and keep an unmatched host probe as its own row.
- Start Command Center with about 30 kB less compressed JavaScript: native conversation streaming and history code now loads with Chat or a pinned Co-Pilot instead of on every page.
- Add context-aware `Cmd+F` / `Ctrl+F`: it focuses the open dialog's, drawer's or screen's search box (expanding a collapsed `#sessions` rail first), works from composers and, with `Cmd+F`, from terminals, and a second press opens a compact find-on-page bar.
- Add the find-on-page bar with a live `N / M` match count, `Enter` / `Cmd+G` for next, `Shift+Enter` / `Cmd+Shift+G` for previous, and `Esc` to close and return focus; matches are highlighted through shadow DOM without changing the page and cleared on close or route change.
- List the find keys in the `?` shortcuts reference.
- feat: pasted text, images and files now sit inside the message box as chips at the cursor, instead of in a strip above it; press a chip to preview it, and remove it with `×`, Backspace or Delete
- feat: a sent message holds each pasted text where you put it, and marks each image and file with a number such as `[Image #1]` that follows the order of the attachments
- feat: attached images and files stay in an unsent draft after a reload, in the same place in the text
- Type without reaching for the mouse: `i`, `/` or Cmd/Ctrl+Shift+L focuses the open message box or terminal, and Shift+Esc leaves it or returns to it, also from inside a terminal.
- The Sessions workbench works from the keyboard: `j`/`k` or the arrow keys step through sessions, Enter opens one ready to type in, `f` searches, and `1`–`5` switch inspector tabs.
- Go to a page with two keys, such as `g s` for Sessions or `g f` for Fleet, and press `?` for the full list of shortcuts.
- A link to a tmux terminal opens its pane also when Sessions is already on screen.
- Pinned child lane rows, their count badge and the closed-lanes toggle now highlight on hover and show a clear keyboard focus outline; lanes that need input keep their warning color.
- Links, tabs, buttons and rows that gave no hover feedback now do: sidebar logo and shortcuts button, Settings tabs, Co-Pilot switcher, Needs You filters and links, Sessions inspector tabs and links, the All sessions link in Runs, run comparison steps, family run cards, slot family links, repair worktrees and Live Plan rows.
- Sessions (Tree, Flat, Repo, PR) and Pinned Workspaces show a live count of running subagents on each session. The count unfolds each subagent with its elapsed time, and a click opens the chat on that subagent.
- A link or reload that names a subagent of a local chat opens on that subagent instead of the parent.
- Settings text now meets WCAG AA contrast (4.5:1) in the sidebar, the General page, section hints, LLM buttons and the Maturity, Templates and Learnings pages.
- The Settings sidebar groups pages into Preferences, Farm machines, Projects and Reference, and every item shows a hover and keyboard-focus tooltip that Escape dismisses and that stays inside the window.
- The Settings page opens with a short guide and jump links to each section, including the Interface & Toolbar tab.
- Empty filters, missing machines or projects, disabled notifications and blocked browser alerts now tell you the next step.
- Settings stacks into one column on narrow screens; only wide slot and tier tables scroll sideways, inside their own box.
- The General Settings page scrolls with the mouse wheel again instead of growing past the window.
- On phones the top bar now fits: `Sessions`, `Runs`, `Needs you`, the connection dot and `Copy link` stay visible and tappable instead of running under the bell, and the `#fleet` slot counts wrap.
- On phones the expanded sidebar opens over the page instead of squeezing it and closes when you follow a link or use anything outside it, and Expand / Restore is hidden where Chat and Workspace never sit side by side.
- `Settings`, Account and the version are no longer cut off in the collapsed sidebar.
- The `Interface & Toolbar` and `Doctor` tabs have their padding back, and ⌘K and the chat profile link say `Settings` instead of `Config`.
- Drops opened beside a chat get the Workspace controls: Expand / Restore and Fullscreen (`Escape` exits).
- The Co-Pilot drawer header keeps the Co-Pilot's name readable on phones.
- The `✦` Quick Actions menu loads when you first open it, so Command Center has less to download at startup.
- Add a Shortcuts tab to Settings (`#config/shortcuts`): search every shortcut, record a new chord, see which action already holds it, get warnings for keys the browser or a terminal keeps, and reset one or all.
- `Cmd/Ctrl+B` toggles the app sidebar and `Cmd/Ctrl+1` to `Cmd/Ctrl+7` open the top seven sidebar pages, from text fields too. The Slot View file sidebar moves to `Cmd/Ctrl+Shift+B`.
- Rebound shortcuts apply everywhere at once: the shell, Slot View, find, Back and Forward, the Workspace beside chat, and the `?` reference.
- Replace the sidebar's text glyphs with line icons. The first seven routes show their jump key: `⌘1`–`⌘7` in the installed app, `⌥1`–`⌥7` in a browser tab. In the collapsed sidebar, hold the modifier to see the digits, or hover or focus an icon for its name and key.
- Add `Option+1`–`Option+7` next to `Cmd+1`–`Cmd+7` for jumping to the first seven routes.
- Add `Option+W` and `Cmd+W` to close the top layer: first a dialog, palette or the find bar, then a drawer, then the active Sessions pane. Sessions keep running, and `Ctrl+W` in a terminal still goes to the shell.
- Sessions: **Running**, **Active** (running, stalled, or needs input), and **Idle** are now one-click filter pills beside **Needs input** and **Stalled**. They combine with search text and `state:` qualifiers.
- Pinned workspaces: child lanes list needs-input first, then running, then idle, each with a status dot. The badge shows active lanes out of the total, and closed lanes sit behind a `+N closed` toggle.
- Chat: pasted, dropped, and attached files stay in the composer when you switch sessions or leave the chat and come back. An upload still in progress finishes in the background.
- Gateway Doctor: sections now run at the same time, so one slow check no longer leaves the rest pending.
- Gateway Doctor: checks stack on phones, so details use the full width.
- Chat: a first message whose image is still uploading no longer clears a new prompt you type meanwhile, or reports its send failure in another chat.
- New CLI Terminal: pick the machine with buttons, start on the last machine and folder you used, and choose from a list of recent folders or `~`.
- New Chat and New CLI Terminal share the last machine and recent folders, on every browser you sign in from.
- Switching a new CLI Terminal to Chat keeps the folder you typed.
- The chat header's liveness pill is now a button that shows a compact count such as `2 active · 1 watch`. It opens a Live activity panel listing running commands with elapsed time and output tail, open approvals and questions, queued follow-ups and why they wait, and active watches. The panel offers Interrupt, Steer now, Cancel queued and Cancel watch. It loads on first open, so the start bundle does not grow.
- Chat links to any Farmslot view (`farmslot://view/#…`), written as markdown links, bare text or inline code, now open in Command Center instead of rendering as dead links.
- Clicking a linked Farmslot session in Chat opens it live beside the conversation on desktop, with Open full, Expand and Close controls; Workspace keeps its open files underneath.
- Chat inline code naming exactly one other session (a distinctive name like `mm-harness-perf-architecture`, a full ID or its 8-character prefix) now links to it: wide windows peek it beside the chat, narrow windows and sidekicks open it.
- Upgrade the lazy-loaded Chat `<native-skills-picker>` into a searchable Skills browser modal filtering across name and description with source badges, per-row Run now / optional arguments / Prefill actions, preserved multi-select Load modes, and direct open from Quick Actions and ⌘K when hidden by toolbar preferences.
- Slim top activity bar: `Sessions`, `Runs`, and `Needs you` jump pills, a GitHub quota chip only below 20% remaining, and a compact host pill that opens connection details. Slot capacity now lives on `#fleet`.
- Project/machine filters are offered on filterable screens behind a `Filters` button; once a filter is active, its removable chips and `Clear` show on every screen it can affect. The `✦` Decisions badge and `Needs you` count the same filtered scope as the Inbox.
- The sidebar keeps six primary routes, gives Pinned Workspaces the full height, and puts `Settings` in the footer.
- The `✦` button opens Quick Actions (Co-Pilot, Dispatch, Decisions, Settings, Devices, alpha routes); `⌘J` still opens Co-Pilot directly.
- `Config` is now `Settings`, with `Interface & Toolbar` and `Doctor` tabs; `#config`, `#settings`, `#doctor`, and `#inbox` links keep working, and `#settings` / `#inbox` rewrite to `#config` / `#decisions`, so copied links only carry shared routes (Desktop opens both; Companion opens `#decisions` and its selected gate).
- Interface density presets (`Minimal`, `Standard`, `Direct Access`) plus per-control toggles for chat header buttons and sidebar shortcuts, saved per account. Hidden chat controls stay one click away in `✦` Quick Actions and `⌘K` for the open `#native` chat.
- The Co-Pilot drawer opens on the primary Co-Pilot under its persona name, and adds `+ Quick sidekick` (an ephemeral chat inheriting its runner and model) and `Customize / New session`.
- Chat and Workspace split with a draggable, keyboard-resizable divider (double-click resets), Workspace Expand/Restore, and browser fullscreen previews that close on `Escape` (including after clicking or tabbing into an HTML report) and keep report links keyboard-reachable. `⌘J` always reopens the drawer on the primary Co-Pilot.
- Open Command Center on Home (`#home`, `g h`): decisions to answer in place, active work with its Work Inspector, and the Ideas queue. Opening it starts no agent session.
- Add the Command Bar on `Cmd+K` and `Cmd+J`. A message goes to your lead, pasted Jira keys and pull request URLs become one dispatch card, `/idea` or `Cmd+I` saves an Idea, and `>` opens a shell.
- Add Lead Mode to the top bar: the Co-Pilot, which wakes on your first message, a chat you pin, or off. It is saved with your account.
- Add the Fleet pill to the top bar. `Cmd+H` shows nodes, slots, version skew, quotas and cleanup.
- Add Quick Shell (`Cmd+Shift+T`, `Option+Shift+T` in a browser tab): a tmux shell on any node, over the page. Hiding it keeps the shell running.
- Track Ideas from Captured through Refining and Ready to Dispatched, with Refine in chat and Promote to dispatch on each card.
- Move the full Command Palette to `Cmd+Shift+K` and the Co-Pilot drawer to `Cmd+Shift+J`.
- Analytics uses the same figures and labels as the Companion screen. Token totals over a billion on the Ops tab now read `1.20B` instead of `1200.00M`.
- Project billed spend is marked with `+` when some metered usage has no price, and a custom range with a malformed date is refused instead of reading all time.
- Show an "Install Mobile Companion" banner in the Gateway connection dialog with Android APK, Play testing, TestFlight access, and install guide links.
- Source status details now show intended versus resolved inputs per source (commit, local patch over its base, tree and lock digests) with a match, pending or drift state and drift reasons.
- Source comparisons show whether node execution is verified or its receipt is still pending.
- Add browser-mode keyboard shortcuts for Back/Forward navigation (`Cmd+[` / `Cmd+]`, plus `Alt+ArrowLeft` / `Alt+ArrowRight` outside editable fields and terminals) without duplicating native Electron Desktop navigation.
- Fleet machine health bars show free disk next to the disk gauge, and a `disk low` (under 100 GB) or `disk critical` (under 50 GB) badge.
- Add review notes to drops on the Drops page and in the preview beside Chat: press Annotate, then note a block or a text selection in markdown, or pin a spot or draw a box over an HTML or image drop. Links and scrolling inside the drop work as before while Annotate is off.
- Send the numbered notes to a Farmslot Chat session as one Markdown message queued for its next turn. The drop's author session is picked first, then the chat beside the preview. Notes stay saved per drop until the send succeeds, and notes written on an earlier version of the drop are marked. Copy as Markdown is available too.
- Drop links in Chat open in a panel beside the conversation, with `Open full page`, `Copy link`, `Open in new tab` and `Close`. Cmd/Ctrl-click still opens a new browser tab. The page address keeps the open drop, so Back and copied links bring it back.
- `#drops` has a `Back` button that returns to the previous view, even after you followed links inside a drop.
- Inspect an HTML drop: press Annotate, then Inspect, and click an element or select text in a labelled static copy to add a note to it. Pins and boxes on the live preview stay available for what scripts add.
- See layout issues while annotating an HTML drop. It is checked at 390 and 1440 px for sideways page overflow, cut-off controls or text, and opaque overlap. Each issue shows its pixels and can be revealed at its width, dismissed for that version, or queued into the editable notes. It is marked sent when the session confirms, and resolved only after a complete check of a newer version at the same width.
- Notes on elements survive a republish: a note from an earlier version can be reattached when its target has exactly one match. Annotate mode and an open note now stay in place when the drop on screen is republished.
- Say what a review note is for: Ask (answered in Chat, the drop stays as it is), Change (the drop is revised on the same slug) or Explore (the detail is expanded). New notes start with your last choice, and older notes count as Change. The message to the session names each note's intent and target, and the drop's exact SHA-256.
- Inspect picks the parts of inline SVG diagrams: a click on a shape, arrow or label selects the node or arrow it belongs to, by its id when it has one, and thin arrows can be hit from a few pixels away.
- Render Markdown drops in `#drops` as formatted documents with a Rendered/Raw toggle, code copy/wrap buttons, and Copy markdown, instead of raw text in an iframe.
- Markdown drops over 512 KB keep the raw inline view with a notice instead of an error.
- Show Changes on a drop with an earlier revision and Edit diagram on a drop with Mermaid diagrams, on the Drops page and beside Chat. The preview and its notes stay as they were under an open tool, and Escape returns to them.
- Send a diagram edit to the session chosen for the drop's notes first.
- Add the `drop-changes-view` element, which steps through what changed since a drop's previous revision. Both revisions are shown as text and never run.
- Add the `drop-diagram-editor` element: edit the Mermaid diagrams of an HTML or Markdown drop with undo and a live preview, then send the edit to a chat as a proposed patch. An edit of an older revision is refused, a syntax error keeps the draft, and nothing is published from the editor.
- Explain `#plan` in plain words (Board, Steps, Lanes, Links) with a short guide that opens when no plan is active.
- Describe a plan to Co-Pilot from `#plan`, or start from a blank plan.
- Add, reorder and remove steps that have not started while a plan runs, and clone an archived or settled plan into a new draft.
- Fit the `#plan` board to phone widths, name the open plan in the Board picker, and reset Add steps when you switch plans.
- Eval runs show their source PR title, case link, Jira key, recipe arm and a BLIND badge in the run list, run detail and family view, and search finds them by PR number, title, Jira key or arm.
- Run Detail shows an operator-only Eval reference strip on eval runs: the linked reference PR, git ref, prior run or package, base and reference head commits, dataset, case, Skills source, harness and comparison eligibility.
- Eval family ids read `experiment-1a2b3c4d` instead of `experime`.
- Evals is in the main menu without Alpha features, and Dispatch opens the blind suite planner directly.
- Evals has three tabs under one header: Datasets, a 3-step Launch with 0 to 5 review fix rounds, and Live & Scorecards.
- Create datasets, add cases, check native builds and launch a saved dataset from Evals.
- Evals cases can be pinned to a git ref with its base and head commits, and plans with mixed task profiles record each trial under its own.
- Compare by AC cards with a recorded clip but no Before/After capture play that clip inline (Play/Pause, Replay, Fullscreen, range badge), confined to its window, instead of empty "No qualified capture" slots.
- AC card headings no longer repeat the AC id (`AC-1: AC-1: ...`).
- Choose a farm first in `Choose workspace or folder`: farm pills sit beside the node pills, work together with them and the search, and show how many slots each farm has.
- Auto-pick a slot in one click or with Enter: pick a farm, or search for its name, and the top row offers an idle slot. When every slot is taken it offers the least busy one and says why.
- See at a glance which slots are idle, busy, reserved or have active chats before choosing one.
- Show a live `Gateway + N/M Nodes` health pill on the Fleet page that opens the Doctor.
- Add a live fleet overview to the Doctor: gateway and node cards with build drift, load, capture-helper and parity results, filters, recent incidents and Recheck now.
- Show an Ephemeral Repair Worktrees strip on `#fleet` host cards with PR links, tier, TTL, disk footprint and a guarded Prune action.
- Session health no longer warns that a large session log risks a host crash: the log is shown as a plain size with what it costs, disk space and host startup time, and is flagged from 512 MB instead of 50 MB.
- The session Linked Work bar folds drops into one `N drops` chip that opens the popover, where each drop shows its label, kind badge and age and opens in Drops.
- Open Linked work on its Drops from the drops count, with readable titles newest first and expired drops folded away at the bottom.
- Delete a drop for everyone from Drops or from Linked work while editing.
- The Linked work popover in Chat lists the newest links first, with type filter chips, counts and search above a scrolling list. `+ Add` opens a labelled form, and Remove shows only while `Edit` is on.
- The Live Plan drawer shows CI counts and review rounds, groups In Flight work by repo, names the PR that unblocks each follow-up, and jumps to the PR, chat or run of every row.
- Open decision cards, pinned Plan cards and a lane's open question now appear under Needs Your Call; a card row scrolls the chat to that card.
- Shipped Today also lists merges the PR monitor saw and sessions closed today.
- Compact the native chat queued follow-ups strip: one `Queued (N)` header, no per-row `Queued` pills, and delivery status only when it is not the default.
- Add one-click between-turn account profile switching in Chat sessions and bulk idle-session failover for exhausted seats in the Node Setup modal.
- Surface 5h/7d quota utilization bars, `loginExpiresAt` expiry warnings, and fleet-deduplicated account status in Fleet machine setup and Machine Config runner accounts views.
- Compare dataset cases and live candidates in Evals, inspect intake changes and see which runs hold commits for promotion.
- The session outline opens on about ten highlights spread over the session. Choose All to see every bookmark and filter by type.
- The rail beside a chat marks only the highlights, and long sessions without model-written titles show about ten chapters instead of one per message.
- Bookmarks no longer list runs of tool calls.
- Decisions is now **Needs You**, in the main sidebar: waiting chats, open decisions and runs stopped at an approval gate in one list, longest wait first. Its badge counts only what waits on you. Links to `#decisions` still work, and ⌘K still finds it as "Decisions".
- Retrospectives, improvement drafts and learnings moved to their own Review & Learnings list, so they no longer bury urgent questions. Filter chips switch between everything urgent, sessions, run gates and reviews.
- Triage from the keyboard: `j`/`k` move through the list, Enter opens the item, and Escape lets go.
- Typing a digit into an improvement's message box no longer answers the decision.
- Sessions rows, the chat header and the session switcher show a chat's Observable Work progress, with badges for an open decision and a verified pass.
- Open a chat's progress strip to see its named steps and their live status.
- New Chat has an "Observable work" option that asks the agent to report its steps.
- The progress strip in a chat header no longer pushes the conversation and the message box off the screen.
- Open the Work Inspector from a chat to see its steps, proofs, Git state, pull requests, decisions and session health. A step opens in place, evidence can be previewed, and the open tab is part of the link.
- Session rows show each step as a segment, and flag stale proofs, PR checks and session logs over 50 MB.
- Add a Terminal tab to the chat Workspace: start a tmux terminal in the chat's folder or attach a running pane, and follow it live beside the conversation.
- Copy a linked pane's tmux target or send it to the chat, unlink it without stopping it, or end its session after confirmation.
- Choose the working directory of a new CLI terminal.
- Fleet Setup runner accounts show one compact quota row per configured seat with primary and secondary window bars, a live reset countdown, active/cooling state, and the sample age when the reading is old.
- Slot View marks its workspace live again after a task folder it looked for turns out to be missing, instead of staying stale.
- Pinned sidebar child lanes that are starting or running show how long their turn (or session) has been going, such as `running · 26m`, refreshed every 30 seconds while the pin is unfolded.
- Hovering a child lane row shows its name, state, error (for example `failed: Native runner exited: code=143`) and when an active lane started.
- Unpin the Co-Pilot shortcut from the Pinned workspaces sidebar with its `×` button and re-pin it from the `Pin to sidebar` toggle in `#copilot`; `#copilot`, `Cmd+J` and the Co-Pilot runtime keep working while it is unpinned.
- Reorder pinned workspaces (slots, runs, chats and Co-Pilot) by drag-and-drop or `Alt+Arrow` keys; the order persists across reloads and keeps pins from other workspace scopes in place.
- `#plan` work graphs render Co-Pilot, worker and reviewer session nodes as dashed pill nodes with their role and observed state, and their inspector opens the chat, run or slot in one click.
- A focused work graph shows its AFK goal (state, slots in flight, spend and duration against caps) with controls to configure caps, activate after typing `ACTIVATE AFK GOAL` against the shown policy digest, and pause.
- Native chat has a lazily loaded `Live Plan` drawer with Needs Your Call, In Flight, Dependencies & Up Next and Shipped Today, kept live from the existing work graph, run and session caches.
- Native chat headers show a `Skills` chip when the session advertises skills: load picked skills into the next message as `/skill` tokens, or attach them for the rest of the session with one message.
- Co-Pilot Settings (Soul & Memory) can set the Co-Pilot display name and pinned startup skills; the name replaces the `Co-Pilot` label in the sidebar, pinned workspace, chat header, conversation switcher and split-pane badges while `#copilot` routing stays the same.
- The `#plan` AFK chip now reflects the gateway AFK goal (on when the focused graph, or with no focus any non-archived graph, has an active goal) and links to that graph's goal bar; the browser-only AFK Mode toggle is gone.
- `#plan` Overview cards and the focused graph header have Dismiss (archive) and Delete with an in-page delete confirmation; when the gateway refuses because runs are still executing, the error shows with an explicit Force retry. Dismissed plans leave the Overview, and a focused plan you dismiss returns you to the Overview.
- The `#plan` Overview offers `Clear stale/settled (N)` when settled or week-old idle plans have no executing runs; it archives each one and reports any it skipped.
- The AFK goal bar shows when approved caps are still enforced while an expanded draft waits for approval, explains that caps limit admission (running work finishes), and clears the typed activation phrase whenever the policy digest changes.
- The Live Plan drawer's open state is kept in the URL (`livePlan=open`), so reload, Back/Forward and shared links keep it open; PR rows open the pull request in a new tab.
- Render pinned Co-Pilot Lead custom cards in `#plan` via `<plan-lead-cards>` reusing `<native-interactive-card>`, live ADR-071 updates, persisted receipt transitions, and rollover-safe Co-Pilot reply routing.
- Show a compact `+N repos` pill with a full-list tooltip in `#sessions` (classic and workbench) when a session spans linked PRs across multiple repos, keeping one row per session with exact unique counts in `Repo` view.
- Show a `+N PRs` stack count indicator in `PR / Work` view when a session spans multiple PRs.
- Settings links such as `#config?setting=chat.composer.delivery` scroll to the exact setting and highlight it for 2.5 seconds.
- Messages sent while a turn is running now queue by default. A saved Steer choice is kept; change it under Settings → Chat composer.
- Show runs that wait for a busy slot as Queued with the slot they wait for, in neutral colors and without an attention badge. The slot picker and abort stay available in run detail.
- Count only the runs shown in the Runs sidebar badge, activity bar and `Active (N)` tab: failed prepares hidden behind a newer retry no longer add to them. `Showing X of Y runs` counts the runs on screen. The button that reveals those failures now sits next to the family's run count and stays in view on narrow screens.
- Sessions whose log passes 50 MB show its size in the chat alert with a **Roll over** button. One confirmation starts a fresh session with a short handover, closes the old one without deleting its log, and opens the new one.
- Pinned chats fold child lanes closed more than 24 hours ago behind a `+N archived` row. Open, failed and recently closed lanes stay in view.
- Lead run detail with the run's screenshots, videos and before/after pairs, ahead of its cost, metadata and documents.
- List screenshots and videos before documents in recipe evidence.
- Open a capture of the task folder itself rather than an attempt's file of the same name, and keep pinned links to the captures of their snapshot.
- Separate Running and Failed counts in Runs and the sidebar, and show targeted dispatches in Slot View.
- Open Session details in a centered dialog with copyable IDs, token usage and cost estimates.
- The session health banner starts as a quiet pill for mild warnings on compacting sessions, and Snooze keeps it collapsed for the session until it turns critical.
- Hand over, the banner summary and the pill open a details panel that explains why the banner appeared and what handing over does before anything happens.
- Read and copy a session's original prompt at any time from the session outline.
- Jump to the start of a long session in one short load, or load all of its history with live progress and Cancel.
- Show why earlier messages did not load in the session outline, with Retry.
- Chat (`#native` and the Co-Pilot drawer) shows an amber/red banner when a session's context, journal size, spend or age crosses its warning line, with **Compact now**, **Hand over to fresh session** (prefills a handover brief) and dismiss-for-turn; critical warnings cannot be dismissed.
- Sessions rail and pane headers replace repeated `CHAT` and `TMUX` text pills with compact monochrome chat and terminal icons with fast tooltips.
- Pane headers now fit on a single row with compact icon controls (pin, expand, open full, color swatch, reorder, and neutral hide) and a direct `+ Terminal` shortcut next to `New session`.
- Grid hiding (`×` and `Clear grid`) uses neutral styling distinct from destructive session termination (`Close session` is hidden on compact overview tiles and styled `.danger` in full chat view).
- Added fast dark-themed CSS hover and `:focus-visible` tooltips across the `#sessions` rail, stage toolbar, native and terminal pane headers, and chat composer controls, and quieted unfocused compact tile footers.
- Sessions sits in a left rail you can drag to resize (double-click resets it), collapse to a thin strip that still shows needs-input alerts, and resize from the keyboard. The width is remembered, and when there is no room beside the panes (a phone, or a wide side nav) the rail stacks above them.
- Tree, Repo, PR / Work and Flat now look different: a nested tree with active/total rollups, foldable repo and work groups with counts plus a "No linked work" bucket, and compact one-line rows.
- tmux panes sitting at a bare shell prompt are hidden by default. A count in the filter bar shows how many, and one click reveals them. Editors, run panes and shells you have tiled or starred stay visible.
- Only the focused pane shows Quick Asks, the session helper buttons and the tmux toolbar, so the panes you are not working in stay quiet.
- feat: search, status filter, run count and the active prepare profile stay at the top while you scroll the Load Run dialog, and slot history gets the same search bar; press `/` to search
- fix: action buttons in the slot header, the slot dialogs and the native workspace have solid fills, visible borders and focus outlines
- fix: labels, metadata, diff line numbers and git status letters in the slot IDE view are readable on dark surfaces
- Slot View opens on its chat. Files, diffs, Drops, run steps, the simulator, the gates and the host terminal open as tabs in a workbench beside the chat, above it, or in two stacked panes. A slot without structured chat still opens on its terminal.
- Links in a slot's chat open in the workbench: file paths at their line, changed files as a diff, Drops, run steps with a link to their evidence, and the live simulator. File paths in a slot's terminal open there too. `Alt`+click opens the other pane, and an item that is already open gets the focus instead of a second tab.
- A ready or review gate shows a card in the chat and a badge, and opens nothing by itself. You decide it in the workbench's Gate tab.
- Each slot and session keeps its own open tabs, and each screen its workbench position and size. A shared link opens its item for that visit only.
- Session Detail uses the same workbench: `Alt`+click a file to read it beside Workspace. The position and size of the former split carry over.
- Two files edited side by side each save on their own.
- Quick Open puts a file in the other pane with `Cmd`/`Ctrl`+`Enter` in both screens.
- Find a file with Cmd+P or Cmd+O (Ctrl off a Mac) in Slot View and in a session. Cmd+Enter opens it in a second, read-only pane.
- Type `@` in a message to insert the path of a workspace file.
- File search ranks matches better, includes new and task files, and works outside Git and offline.
- Open Slot View in IDE mode: files, search and source control on the left, tabbed and split editors in the middle, and the chat or terminal docked at the right or the bottom. `IDE | Chat` in the header switches to the chat-first layout, and the choice is kept.
- Keep the sidebar and the chat open when a file link in the chat, the terminal, Problems or PR comments opens a file at its line.
- Add `Cmd+N` for a new file in Slot View where the browser leaves the key to the page, and say why a new file could not be created.
- Keep a gate open in Slot View after a reload, and show the file text at the right line when a problem or PR comment names a file that is open as a diff.
- Run Detail shows a run's recipe evidence in one Recipe panel: attempts, their files, the viewer, the quality report, learnings and replay. A replay opens its new attempt once the run has saved it.
- The Recipe drawer of Slot View is gone. Old slot links to a recipe, an attempt or a file open the same evidence in the run.
- A recipe link to an attempt or file the run no longer has says so instead of showing another one.
- Fleet shows an amber `NODE BEHIND` or `HOST REFRESH PENDING` badge with node and gateway builds and the deploy command in its tooltip.
- Version Details colors a node green only when it runs the gateway's build, amber when behind, ahead or unknown, red when incompatible.
- The Chat header node badge turns amber when the session's node needs a redeploy or a host refresh.
- Sync pinned slots, runs, sessions and the Co-Pilot placement across your browsers and devices. Pins already saved in the browser are carried over.
- Sync Quick Asks the same way. Offline edits are merged when the browser reconnects.
- Sync composer delivery, composer shortcut and account-profile visibility across your browsers and devices. Choices already saved in the browser are carried over.
- Show preference proposals from Co-Pilot as a card with the current and proposed value, Apply, Undo and Show in Settings.
- feat: comment on selected diff lines in a chat's Changes view; each comment is a chip in the message box, so notes on several files go out in one message
- Change a chat's model or effort from its header between turns
- Continue a chat in another runner, with a short handover that quotes the last messages
- Start a chat in a new worktree from the workspace picker, with an optional base and branch
- Restore a turn's files from the chat, and undo the restore
- Long chats mount only the rows around the viewport, and older history loads as you scroll up without moving what you read.
- A rail beside the chat marks prompts, plans, requests and errors. Click or drag it to jump, including into history that is not loaded yet.
- The outline panel lists bookmarks, chapters and the words the session uses most. Choosing a word steps through the turns that use it.
- Settings has a switch for model-written chapter titles (off by default) and the model that writes them.
- The Saved output pager is gone; the chat itself now scrolls to the start. Omitted tool output loads in place.
- Browser find (Cmd+F) sees only the mounted part of a long chat.
- The Work Inspector shows the project of a session without a slot, opens its files, diffs and a slot of that project from `Git & PRs`, and lists attached Drops apart from the checks of the node, also under the pull request they are about.
- Runs is back in the sidebar with its active run count, one click from Sessions. Each remembers the view you left there.
- Run list: **All sessions**, **+ New Run** and the filters no longer run into the window's right edge.
- The Command Center served by the gateway stays available while a new version is being built.
- Upgrade Session Workspace drawer with a collapsible compacted Changes tree, status filter pills, sticky open file across Changes/Files with ancestor auto-expand, a 6-file open-tab strip, compact split editor dropdown, clickable path breadcrumbs, Prev/Next changed-file stepping, Unified/Split diff toggle, lazy-loaded RFC-4180 CSV/TSV table preview, and a Working tree vs Branch diff scope switcher.
- Needs You takes its rule for which decisions hold a run up from the protocol, shared with session run watches. What it shows is unchanged.
- The device panel says why a picture cannot be trusted for input, with the macOS Accessibility steps when that grant is missing.
- Load chat decision-card parsing and receipt sync with chat views instead of on every page, cutting about 8 kB gzip from the Command Center cold start.
- Reply to a specific chat message with the new Reply button beside Copy; the next message quotes it.
- Pastes of 6 or more lines, or 400 or more characters, become a "Pasted text" chip in the chat composer and New Chat, with a preview, Paste inline and Remove.
- Pin or unpin a session from the header of its side peek.
- Choice cards now say which question still needs an answer when submit is disabled.
- A tiled terminal whose tmux session ended now says "Terminal session ended." and has a Close button. Every tile without a live terminal can also be closed with × in its title bar.
- Redesign the native session health banner into a compact single-line dismissible strip that collapses on dismiss (including critical alerts) into a tappable red or amber pill on both desktop and narrow mobile viewports.
- Links in an HTML drop no longer leave a blank preview: `farmslot://view/` links and the gateway's own `/#...` and `/drops/<slug>` links open in Command Center, with Back; other links open a new tab; `#anchors` still scroll.
- When a preview reloads itself or ends up on another page, **Back to the drop** opens the drop again.
- Import dropNotesDelivery from @farmslot/protocol in drop-diagram-controller after Drops Inspect moved the helper.
- Eval candidate badges now show the carrier flow (`EVAL · QA`, `EVAL · BUG`) and the tooltip names the real carrier instead of always saying `dev carrier`.
- The `#runs` Flow column is wider so `EVAL · <flow>` badges stay on one line.
- Stop showing `PR missing` and `Rescue PR linkage` on eval candidate and artifact-only runs, which never publish a PR.
- Rename **Roll over** to **Replace session**, which starts a fresh session and closes this one, and **Hand over** to **Copy handover brief**, which leaves this one open.
- Large chats on slow links get 45 seconds to open instead of 15.
- Fleet's Attention filter no longer lists every slot of a machine that is unhealthy or low on disk; the alert stays on the machine header. It also skips disabled slots, unless they are missing from the pool or have a pending decision, and busy slots running a blind trial.
- A machine whose only problem is low disk space now shows Ask Co-Pilot on its header, and the prompt includes the disk alert.
- The Needs You badge in the sidebar, the activity bar, the ✦ button, Quick Actions, and the Command Palette's "N pending" now show the same count: waiting chats, urgent decisions, and runs stopped at a gate. The ✦ button, Quick Actions, and the palette used to count every open decision, retrospectives included.
- The keyboard shortcut list, panel loading and error messages, the notification tray, and the Co-Pilot context chip now say "Needs You" instead of "Decisions". `#decisions` and `#inbox` links still work.
- Fleet's Attention filter now uses Companion's rule for Fleet issues. It now also flags `sim:FAIL` and `emu:FAIL` slots, ghost slots missing from the pool, ready slots that cannot take work for a reason other than being cold, and slots on a machine that is unhealthy or low on disk. Slots whose device or dev server is just off are not flagged.
- Fleet slots no longer show "Parked work unknown" when parked work was never probed; only a reported parked snapshot count renders.
- Disabled Fleet slots show why (off in pool, repo blocked, config error, not in pool, node offline) with a tooltip that names the installer RAM auto-fit.
- Instruction files of a chat are now buttons: click `AGENTS.md` or `CLAUDE.md` to read the file in a preview dialog with a Copy button.
- The Instructions panel shows the text Farmslot appended at launch, under its own heading.
- New Chat shows its nodes as buttons above the folder bar. One click switches node and picks the folder last used there, unavailable nodes are shown disabled with the reason, and the workspace picker opens on the chosen node.
- Tool approvals are two buttons, Ask and Bypass / yolo, in New Chat and in the session header.
- Arrow and number keys pick a node or an approval mode while its buttons have the focus.
- Progress Home shows the dispatches still waiting for a slot and links to the dispatch queue.
- Collapse superseded failed `prepare` attempts behind an inline family disclosure toggle on `#runs`, bypassing collapse for `status=failed`, Manage mode, matching search queries, and `run=<id>` deep links.
- Add a plain-language hover tooltip for the `reconciling` run status badge on `#runs` and Run Detail.
- Add a clickable `Created` sort column alongside `Updated` on `#runs` (toggling `newest`/`oldest`) and fix `Runner / model` pill overlap by adding `.effort` divider padding, widening the column, and omitting redundant `default` effort inside dense `#runs` rows while keeping it in `title`.
- Approve Publish on a Needs You card now works. It approves the exact package shown on the card, and is refused if the package changed since. Review and output-review answers from the card are also tied to the version you saw.
- Replace personal repo install and dev-script hints on the Hosted Command Center first-connection screen with neutral team-setup, `farmslot up`, `farmslot doctor`, and gateway URL/token connect instructions.
- Make backticked `farmslot://view/#drops?drop=...` URLs clickable in Command Center chat markdown while keeping non-drop inline code plain and avoiding nested links.
- Open Quick Shell on the node and folder you last launched in, with the keyboard on `Start shell`: `Cmd+Shift+T`, then `Enter`. It shares that memory with CLI Terminal and New Chat.
- Choose the Quick Shell node (`←` `→`) and one of its last three folders (`1` `2` `3`, `↑` `↓`) with buttons instead of a dropdown, or type another folder. Each node and folder keeps its own shell; `Shift+Esc` leaves the terminal to switch.
- Long-running or costly sessions with healthy context no longer show the `Replace session` banner. A growing session log shows a small pill, with `Replace session` in its details.
- Acceptance criteria proven only by tests or a scripted probe no longer read "Proven in app".
- Prevent Run Detail and `#runs` status badge clipping (`Bloc...`) by wrapping the detail header, applying `white-space: nowrap; flex-shrink: 0` to status pills, and keeping the primary blocked header badge concise (`Blocked`).
- Remove redundant `blocked disposition` / `failed disposition` pills when the run status already reports that state, while preserving distinct secondary dispositions like `impl: fixed` and `already fixed`.
- Add an amber blocked/reconciling explanation callout in Run Detail stating why the run stopped and the operator's next step (handling uncertain-delivery / worker-left-running holds, artifact capture failures, comparison/`artifact-only` runs with retained evidence, and live retained-slot runs without duplicating `run.error`), and align `Replay evidence`, error boxes, and worker recovery borders to matching warning severity.
- Fix Run Detail replacing an output review's evidence with the baseline recipe run; it keeps the attempt the latest-valid pointer names.
- Compare by AC shows Before and After only when both exist, one proof card otherwise, and one line for criteria without media.
- Show unlinked captures as thumbnails when no criterion has media, and start the Acceptance criteria panel collapsed while the output review already lists the criteria.
- A finished work unit shrinks from the full-width bar to a small `Work · Done` chip once the chat moves on. The Work Inspector lists the chat's past units and opens any of them.
- `#sessions` search respects Show closed: closed sessions appear only while it is on or when the query says `state:closed`.
- Search results keep relevance order, title matches first, and cards say which field matched when the title does not show it. `prompt:` searches opening prompts.
- Fix scrolling across Doctor and Settings tabs (`#doctor`, `#config`, and `#config/interface`) so diagnostics scroll cleanly to the bottom, General settings fill the full height below the tab strip, and Interface & Toolbar scrolls along the right edge without double scrollbars.
- Sidebar lanes labelled only `Lane N`, `Spike N` or `Track N` now also show the session name, open or closed.
- Needs You and Home cards link to the screen that answers each decision instead of offering its answers; `Enter` opens that screen and number keys work only on an opened decision.
- Slot View remembers which panels you left open or closed for each slot: Task, streams and run steps. They start closed.
- Slot View no longer opens panels by itself. A waiting ready or review gate shows a count on the gate badge.
- A session remembers whether its Workspace was open. Closing Workspace keeps it closed after a reload.
- Decision cards answered, dispatched or dismissed in Companion or another browser now close here right away, and yours close there. A card another device already dispatched is not dispatched twice.
- **Dispatch now** checks with the gateway first, so a card another device just dispatched or answered does not start a second run.
- Sessions now shows one row per tmux session with a window count and the most urgent status. Click a window tab to switch without opening another tile.
- The Work Inspector opened from Progress Home has an `Open chat` link beside `Hide` that goes straight to that session's chat.
- Load the Fleet view on demand, so other Command Center pages start with about 13% less compressed JavaScript.
- Command Center starts about 19 kB (gzip) lighter: the fleet's slot cards and Node Setup load when you first open them, and chat-only code no longer loads with every page.
- Node Setup takes keyboard focus when it opens, so Escape closes it and returns focus to the Setup button.
- Slot View does less work: opening files and live run changes no longer render the chat and terminal each time, and typing in the Load Run and Slot History search takes about a quarter of the script time.
- Terminals show their screen as soon as it arrives. Output sent while a terminal attaches is no longer dropped, and opening one no longer attaches twice.
- Programs in a terminal can no longer write to your clipboard (OSC 52) unless you allow it in Settings → Interface & Toolbar. A blocked write shows a notice. tmux copy mode needs the setting; selecting with the mouse does not.
- Deduplicate Workspace markdown document rendering and styles onto the shared `markdown-document-preview` helper so `#native` Workspace previews share formatted typography and code-block Copy/Wrap actions with `#drops`, while preserving code-block Wrap state across syntax-highlight updates.
- Export `MAX_PREVIEW_BYTES` from `artifact-response.ts` and reuse it across `#drops` markdown preview sizing and preview tests instead of duplicating numeric byte limits.

## 0.41.0 - 2026-12-18

- The Co-Pilot attention badge clears as soon as you dismiss or answer its open card in any chat view or tab, without waiting for a new message.
- Streaming Co-Pilot replies no longer reread saved card receipts or rebuild the conversation on every chunk to update the badge.
- Drops now load through `drop.list` and open artifacts only through `/api/drops/*` grants.
- `#sessions` groups Chat sessions as a Tree, by Repo, by PR / Work, or Flat, with child-lane rollups and orphaned lanes promoted instead of hidden. The grouping and search persist in the URL as `sessionGroup` and `sessionQuery`.
- The `#sessions` search box queries `native.session.search`, so `pr:`, `ticket:`, `branch:`, `repo:`, `artifact:`, `parent:` and `state:active|closed` find sessions, closed ones included.
- Pinned sessions in `PINNED WORKSPACES`, Co-Pilot included, show a child-lane count with attention and expand to their lanes.
- The session header shows linked PRs, tickets, runs and drops, plus a lazily loaded `+ Link` popover to attach links, remove manual ones and dismiss auto-attached ones.
- `Cmd+K` lists `Sessions & PRs` matches from `native.session.search`, loaded on the first typed query.
- Allow the dispatch wizard conflict check to permit concurrent `review-pr` and `qa` runs on the same `(ticketOrPr, project)` while keeping same-flow and mutating conflicts blocked.
- Sessions cards and tiled pane headers lead with a bold session name, with runner/model and machine/folder as secondary details.
- Give any session a background tint from a curated dark palette (or reset it) from its card or tiled pane header. The tint belongs to that exact chat, run, tmux session or idle slot shell and is saved across reloads.
- Reorder tiled chat panes by dragging their header grip, or with the move buttons and arrow keys. Reordering is offered only when every tiled pane is a chat, because the chat order is the Sessions link: copied links and Back/Forward keep it, and live panes never reconnect when moved. Grids that include terminal panes keep their fixed order.
- One shared color-coded runner/model badge now appears on Sessions, tiled panes, the full chat header, Runs, Fleet slot cards and Dispatch. Runs keeps the `default` and `off` effort labels.
- Display inline live session cost (`$0.42` exact or `~$0.42` estimated) in the Command Center native chat header using the shared `LiveSessionUsage` + pricing contract while omitting local-free and unavailable sessions.
- Chat messages draw fenced `mermaid` blocks as dark-mode diagrams, with Diagram/Source toggle, an Expand view that zooms and pans, Copy, and a Wrap toggle on the source. Mermaid loads only when a diagram appears; an unfinished or invalid block stays as source with a short status.
- Mermaid draws in a hidden frame whose content security policy allows no network, and the diagram shows as an image, so nothing in a diagram (image nodes, actor icons, CSS from any diagram type) can make the browser fetch a URL. Image nodes show as source with an error.
- The streaming cursor no longer shows as raw `<span>` text inside a streaming chat message.
- Chat: queue several follow-up messages in a row while a turn runs; a queued message now shows only in the queued strip, not also as a pending bubble. Cancelling one edited from another client puts back the edited text; an edit longer than 4 KiB comes back as the host's 4 KiB preview, marked as cut short. Two open tabs keep each other's queued messages.
- Chat: press `/` to focus the composer, and `Alt/⌥ + Enter` to send with the other running-turn action (queue instead of steer, or the reverse).
- Chat: an open card stays clickable when you reply in free text or a worker's queued message arrives; only a later card asking the same thing replaces it, and only that card.
- Switch the chat view between the parent conversation and any running or finished subagent, with a Parent/subagent switcher bar, a Back to Parent button, Escape, and Alt+[ / Alt+] to cycle. Clicking a subagent in the live strip or the subagents popover opens its live timeline. The parent keeps its scroll position and the composer keeps its draft.
- The selected subagent is kept in the URL (`subagent`, bound to its worker attempt or session by `subagentScope`), so reload, Back/Forward and copied links reopen it. Choosing another worker attempt opens it on its Parent, and Back returns to the previous attempt with its subagent.
- A finished subagent loads in bounded batches until its history ends, keeping the newest 4,000 projected events, and a view says when the runner recorded only what the parent saw.
- Co-Pilot is pinned first in the sidebar's Pinned workspaces with its live status, runner and model. It shows needs attention when the runtime fails or when Co-Pilot waits on you for an approval, a question or an unanswered card. Its status reads checking while the first read is pending and offline only when the gateway is disconnected. Clicking it opens the full Co-Pilot view.
- Your saved pins of the Co-Pilot session, including the one its last rollover replaced, show only through that shortcut. A chat you named Co-Pilot stays a normal pin, and with Co-Pilot turned off every saved pin stays visible.
- The Cmd+J Co-Pilot overlay header has an Open full view button that closes the overlay and opens the full Co-Pilot view.
- The Co-Pilot Soul tab shows the bundled playbook read-only and edits only your custom operating procedures, which now add to the bundled playbook instead of replacing it.
- Add a one-click `New session` rotation action in `#copilot` and the `Cmd+J` Co-Pilot overlay drawer, and omit explicit `safetyTier` on cold starts and header restarts so Co-Pilot preserves its configured default tier while `Start sandboxed` remains explicit.
- Settings: the Default Session Interface (Farmslot Chat or CLI Terminal) is saved on the gateway and shared with Companion and the CLI instead of per browser. Dispatch, Run Flow in the session launcher, and roadmap and backlog refinement follow it (freeform chats always open in Chat); a pick in Dispatch now applies to that launch only.
- Roadmap and backlog refinement open in Chat when they run in Farmslot Chat, with a per-launch Interface choice in the refine dialog.
- A CLI Terminal choice saved per browser before this change is not carried over: pick it again in Settings to keep tmux as the default.
- Open chat links to the current gateway’s drops in the authenticated Drops viewer.
- Edit the gateway's external file preview folders in Settings.
- The hosted Command Center checks Chrome's Local Network Access permission before opening a socket to a LAN, loopback or Tailscale gateway, and shows an "Allow local network access" button (or site-settings guidance when denied) instead of failing silently.
- A candidate denied Local Network Access no longer blocks failover to another candidate the browser may reach (for example a denied tailnet address next to an allowed localhost). The permission action also shows on saved-workspace views, and Doctor stops suggesting `farmslot up` while the permission holds the connection.
- On a device where the permitted candidates cannot connect (for example `localhost` on a second tailnet device), the Local Network Access action now appears for the candidate still waiting on permission instead of retrying the unreachable one.
- A failed permitted candidate (for example `localhost` while this machine's gateway restarts) keeps auto-reconnect on; the Local Network Access action shows alongside it and is published on the same disconnect, so onboarding, the saved-workspace indicator and Doctor never miss it.
- Only a real socket failure counts against a gateway candidate: submitting a password or pairing code on a hosted page keeps its endpoint, and Doctor keeps the "Waiting for gateway" copy while a permitted candidate is still retrying.
- Chat links a relative file path only once the session's node finds the file, under the cwd or a directory named in recent messages; otherwise it stays plain text. A path not found is checked again when the conversation next updates, at least 30 seconds later, and a failed check is retried after 5 seconds; a native host too old to check paths leaves relative paths plain.
- A file that cannot open shows a short message and leaves the file tree as it was.
- The native chat view no longer reserves an empty row under the header when there is no error, and the Tool approvals control sits on one line.
- The native session launcher now defaults tool approvals to Bypass. The URL carries `approvalMode=ask` only when Ask is selected.
- Sessions saved before approval modes existed resume and display as Ask.
- Chat header shows a node badge for the session's execution node and wraps its controls into identity and action groups on narrow panes.
- Directory links in chat open a clickable folder listing, and PDF links render in the embedded viewer.
- After a UI build reload, What's new lists only the commits between the previous and current build, with full release notes collapsed below.
- The chat header badge reads `Cards: N open` while decision cards wait for an answer (else `Cards (N)`), and the drawer splits **Open** decisions (newest first, with Handle and inline Dismiss) from **Past** cards with what was chosen and a Sent, Dispatched, Dismissed, Superseded or Queued pill.
- A card answered on another device is locked in the transcript too, not only shown as handled in the drawer.
- Runners that steer only by interrupting show "Interrupt & send" behind Queue, and ask before cancelling running tool calls or subagents.
- Typing plain text in the chat composer no longer re-renders the timeline, and the draft is saved once typing pauses (and on send, session switch, teardown and page hide) instead of on every keystroke.
- Hosted Command Center shows "TLS missing: open gateway UI or run `farmslot certs setup`" with a gateway UI link when its only gateway candidates are `ws://`, instead of the generic first-connection screen.
- Remove stale Alpha `Roadmap`, `Backlog`, and `Graphs` navigation menus and collapse duplicate planning entries in the Command Palette while redirecting legacy hashes onto `#plan?tab=ideas|queue|graph` with zero Alpha banner.
- Redesign `#plan` to land on the `Graph` tab in a visual Multi-Graph Canvas Overview with 1-click focus into DAG or Swimlanes, remove the fleet-wide `.slot-pills` wall from the Plan header, and collapse idle multiplexer notices.
- PR review executions get a Transport choice: Gateway default transport (new rules start here), Farmslot Chat or CLI Terminal. PR monitor summaries show the transport.
- Runs view switches between `Active (N)` and `All` in one click; old `runsTab=history` and `runsTab=all` links still open.
- Newest and Updated sorts list recent eval runs in date order with product runs instead of below them.
- Lane pills (All, Product, Evals), quick tag chips from recent runs, and a `Clear filters` button replace the lane dropdown.
- Render provisional live run cost badges (`~$X.XX live`), combined finalized + live totals, and explicit unavailable states in Command Center run detail cost summaries without per-runner branches.
- Surface standalone native sessions waiting for approval or input in the Command Center Decisions Inbox and unpinned sidebar indicator with distinct amber attention badges separate from Co-Pilot.
- Surface 0-slot PR monitoring badges, active repair tier, lazy worktree footprint with 1-click Prune, Move to Long-Term Monitoring, and Escalate to Full Slot controls in `#prs`, and project monitored PRs onto the `#plan` multi-graph canvas.
- Slim Command Center cold-start bundle by lazy-loading background content prefetching and keeping non-cold-start `client-cache` modules out of the eager `protocol-cache` chunk.
- Disable Open in Editor in native workspace previews when a `~/` preview read fails and has no resolvable editor URL.
- Notify chat follow-scroll when Mermaid diagrams settle layout and add keyboard arrow panning inside the expanded Mermaid dialog.
- The account menu and its load-error buttons stay on screen when the window is narrower than the saved sidebar width.
- Long device names in the account menu and its sign-out dialog wrap instead of running off screen.
- Load the account menu (sign-out, signed-in devices) on demand and drop unused sidebar styles, bringing the cold-start bundle back under its 895 kB budget.
- If the account menu fails to load, a small overlay offers Retry and Reload without shifting the sidebar or header.
- Selected items in the sidebar pinned workspaces and the Runs list share one selection style (tinted fill, accent bar, `aria-current`/`aria-selected`); attention shows only as the status dot and label, not a competing border, and a pinned run with an open decision says "needs attention" next to its status. `aria-current` follows the open route.
- Header Projects/Machines filter chips meet WCAG AA contrast, expose `aria-pressed`, and mark active filters with a check.
- The chat header drops the session switcher and New session button for farm users; New Chat Session and Switch Chat Session are Quick Actions (a new session from a Chat session open in Chat, Sessions or Co-Pilot, or the only Chat tiled in Sessions, starts on its machine), and the Sessions screen keeps both. Native-only users keep both in the header.
- The subagent count renders once in the chat header.
- Session details show session cost, or token totals with "Cost unavailable" when the session has no priced usage.
- Reload a Command Center tab once when a lazy panel fails to load because a newer build replaced its chunks, instead of showing the lazy-view error. A per-build session stamp prevents reload loops.
- Keep a card answered while the session is busy showing Queued, through other queued messages and a reissue of the same card id, until its reply is sent or cancelled.
- Show how many subagents are running in the switcher bar, and fade finished and failed subagents.
- Tell the operator to redeploy the node (`farmslot node deploy <node>`) when its runtime cannot read subagent conversations, instead of a raw method error.
- Explain that a steered message waits for the running tool call to finish, with Stop as the urgent option.
- Show the "Gateway offline · Reconnecting…" notice once, after five seconds offline, instead of on every reconnect attempt.
- You can steer again while the agent still runs a command. One steered message no longer disables Steer and Queue until that command ends.
- Choose Enter or Shift+Enter to send chat messages and set Steer or Queue as the default during a running turn in Settings.
- Opening the hosted Command Center (farmslot.io/cc) in a browser with no saved gateway now shows the first-connection screen without dialing a same-origin `/ws` that the static site does not serve. A gateway-served Command Center still connects to its own `/ws`.
- Align `terminal.subscribe` and `terminal.workerSubscribe` UI request timeouts above the gateway's 15s remote PTY attach budget, distinguish explicit "Open current slot terminal" opens from automatic role-pane exit postmortem banners, and include the sanitized failure reason in `[Failed to subscribe to <target>: <reason>]` terminal output.
- Open completed native worker conversations with Continue in Chat.
- Continuing in Chat permanently ends warm resume and handoff for that worker, even after the chat closes.
- Review machine pickers list host-default machines with a "host default" label and hide machines whose review capacity is 0.
- Slot actions say why a slot is unavailable, such as a disk that is not mounted, instead of "Slot is disabled".
- Display warm review incremental `+$delta` alongside cumulative chain totals in Run Detail cost summaries and the Review Chain card.
- Coalesce terminal input characters arriving while a `terminal.input` or `terminal.worker.input` RPC is already in flight while keeping idle keystrokes at 0ms delay, and drop buffered input cleanly on target, worker, subscription, or connection changes.
- Cache parsed worker reference objects on `terminal-view` so incoming `terminal.data` chunks avoid per-chunk `JSON.parse` overhead.

## 0.40.0 - 2026-12-09

- Add a 1-click `Replay prior recipe (0 LLM)` button inside the Acceptance Criteria panel's prior-family-proof notice whenever a replayable family recipe and project `hooks.recipe_run` capability are available, invoking `recipe.rerun` with `sourceRunId`, live running feedback, inline error reporting, and automatic refresh of acceptance and recipe queries on completion.
- Upgrade the Co-Pilot dispatch proposal card (`native-interactive-card`) with live fleet-aware `<sleek-select>` dropdowns for Project, Machine, and Slot (including Idle/Busy/Held status badges and graceful custom/pre-filled value preservation), add a canonical `"Open in full Dispatch ↗"` link prefilled with the card's selections, and route `transport: "native"` card dispatches through `run.createNative` while forwarding `executionTemplateId` and `qaProfileId`.
- Replace ambiguous user-facing `"Native"` chrome with compact `"Chat"` labels and a monochrome inline SVG chat-bubble glyph across Command Center navigation, Sessions split view, Co-Pilot, Dispatch, Settings, and Launch controls (retaining `"Farmslot Chat"` in explanatory tooltips, help, and empty states), and alias `#chat` routes onto `#native`.
- Reorder the Command Center sidebar so `Fleet` leads the primary operational nav (`Fleet` → `Sessions` → `Plan` → `Runs` → `PRs` → `Decisions` → `Devices` → `Drops`, with `Setup` hidden once connected) and move `Co-Pilot` and `Dispatch` into a cleanly separated secondary section while preserving `#copilot`, `#dispatch`, and `Cmd+K` navigation.
- Update empty-hash default routing so global admins land on `#fleet` instead of `#copilot` while keeping onboarding routing intact for unconfigured non-admin browsers.
- Render a calm status notice in `#native` when a live session runs on a skewed native host pending automatic drain-on-idle refresh.
- Add Plan v2 Phase 2 Slot Swimlanes (`Swimlanes (Slots)` alongside `Dependency Map (DAG)`) with drag-and-drop and keyboard/button lane reordering, slot pinning or Auto pool return (`workGraph.reorderLane`), card stack dropzones and quick dependency wiring (`workGraph.upsertEdge` with inline cycle-rejection feedback), a pinned `Parked · 0 Slots` summary tray for Detached CI/Review Watch runs, a collapsible `Quick Drop` bulk ticket intake drawer (`workGraph.addNodesBatch`), and interactive DAG edge add/toggle/delete controls (`workGraph.upsertEdge` / `workGraph.removeEdge`).
- Extract shared media and file preview primitives (`media-preview-pane.ts`, `media-preview-pane-styles.ts`, and `workspace-file-preview.ts`) backed by `utils/artifact-file-types.ts` as a single source of truth for image, SVG, audio, video, PDF, sandboxed HTML (`Preview | Source`), and binary fallback previews across Command Center.
- Wire `#slot` (`slot-view`), `#native` workspace inspector (`native-workspace`), `<media-lightbox>`, interactive media cards, recipe artifact previews, and `<artifact-content-preview>` to the shared preview primitives so media and HTML files render consistently with zero duplicated preview markup.
- Enable full file browsing, reading, editing, saving, creating, renaming, deleting, and terminal usage in `#slot` (`slot-view`) on non-git workspaces (`git.status` with `repository: false`), skipping git-only PR detection, branch diff, and `git.files` index lookups, rendering a calm `"Not a git repository"` status message in Source Control, and displaying a subtle `no git` indicator instead of a blank or unknown branch badge.
- Render compact live active-subagent progress rows with model, activity phase, and local elapsed duration above the chat composer, highlight active subagent count in the header, and display resolved/inherited models in subagent inspection popovers.
- Add shared `<unified-session-launcher>` component (`Freeform Chat` | `Run Flow`) backed by `unified-session-launcher-model.ts`, supporting slot freeform sessions (`slot.claimManual` + optional initial prompt), slot-pinned configured flows (`config.templateOptions` → `run.createNative` / `run.create`), and folder-only freeform sessions that automatically hide `Run Flow` while displaying `cwd`.
- Mount `<unified-session-launcher>` in both the Fleet slot launch modal (`<slot-manual-session-modal>`) and the `#native`/`#chat` new-session launcher whenever the selected workspace resolves to a farm slot.
- Surface a compact, clickable/copyable `cwd` chip in the native session header and show `sessionCwd` with a copy button in the `Files / Changes` workspace drawer header.
- Add desktop-safe `⌘D` alias alongside `⌘⇧D` to toggle `Files / Changes` when focus is outside editable inputs or editors.
- Wire an authorized folder browser powered by `native.node.listDir` into `<native-workspace-picker>`'s Custom Folder tab with drill-down, breadcrumbs, up navigation, and current-folder selection.
- Visually differentiate git-ignored files and directories across both `#native`/`#chat` Workspace Files and `#slot` File Explorer (`<file-tree>`) with `.git-ignored` / `data-git-ignored="true"`, muted text and desaturated icons that brighten on hover/selection, ancestor inheritance for expanded ignored folders, and `(git ignored)` tooltips while keeping entries expandable and readable.
- Surface the gateway's plain-text error explanation on non-OK artifact responses in `<media-lightbox>` and verified previews (falling back to `HTTP <status>` only for empty or HTML error pages) and add a Retry action on load failures.
- Add a `Preview | Source` view mode toggle to `<media-lightbox>` HTML artifact previews while preserving the strict script-disabled sandboxed iframe (`referrerpolicy="no-referrer"`, no `allow-same-origin` or `allow-scripts`).
- Enable Resume conversation and seamless Resume & Send actions for closed/failed resumable `fixedTarget` (Co-Pilot) sessions in Command Center while keeping compact split-view tiles read-only, routing Co-Pilot resumes through `copilot.start({ mode: 'resume' })` to preserve conversation identity and history.
- Replace the misleading `"No files"` / `"No git data"` empty state in Slot View when workspace reads return an expected absence (such as a retired run that released the slot or still-arming watches) with a clear status notice and a one-click `Show live slot files` or `Retry` action.

## 0.39.0 - 2026-12-08

- Add a collapsible L1–L5 maturity guide table and quick level-up tutorial, rich level/capability tooltips, and inline efficiency context to the Farm Integration Maturity page (`#config/maturity`).
- Add inline backward history loading (`Load earlier` / `Jump to start`) at the top of `#native` and compact timelines with `scrollHeight`-delta scroll preservation, render `context.compacted` events as subtle horizontal dividers, keep `"Read saved output"` strictly for mid-message omissions, and expose Lifetime lane stats inside the on-demand Session Inspector popover.
- Open active Work Graphs directly on the Dependency Map canvas with an inline plan switcher and `All plans` toggle, upgrade DAG edges to collision-free semantic pill badges (`↳ Stack`, `🔀 Rebase`, `⏳ Merge`, `→ After`), and embed the collapsible `? How Plan & AFK work` workflow and edge cheat-sheet guide inside `#plan` (ADR-077 Phase 1).
- Add a `Close all (N)` button and `Alt+Shift+W` keyboard shortcut in the Sessions split-view toolbar, prevent bare interactive tmux shells, idle hooks, and observability-degraded panes from raising false `Needs input` alerts, and show the specific truncated reason inline on alert chips with the full reason in the tooltip.
- Carry global `projects` and `machines` filters across Command Center route navigations unless explicitly overridden, remember and restore each sidebar section's last-visited URL state (with re-click active-section reset), persist Backlog/Work Graph/Roadmap URL state inside `#plan` tabs, and persist `#fleet` search (`q`), `#drops` search (`q`), and `#finetune` tab (`tab`) via canonical URL parameters.
- Progressive disclosure for single-engineer / single-node setups: hide redundant `Projects:`/`Machines:` global filter groups (returning an empty bar when both are trivial and no filters are active), hide single-machine review/terminal/PR machine selectors when there is only one matching machine, and auto-select the sole non-node principal in the pairing dialog while collapsing pairing authority options behind an expandable advanced section.
- Progressively disclose worker node and multi-account runner profile pickers in Dispatch and New Session for single-engineer and single-node setups, remove empty read-feedback vertical gaps, move profile management (add/remove) into machine Config under Runner accounts, and add a scoped "Show multi-account runner profiles" Settings opt-in.
- Keep the Command Center Co-Pilot overlay drawer open and non-blocking across screen navigation (transparent pass-through backdrop with no click-outside dismissal, automatic screen-context updates as routes and hash parameters change, and intentional close retained for `×`, `Esc`, `Cmd/Ctrl+J`, and full-screen `#copilot`).
- Contain Fleet List View slot tables inside a horizontal scroll wrapper with `min-width: 0` flex containment so rightmost row actions stay inside the machine group card on narrow viewports, and truncate copy-link header status text to a single ellipsized line with a hover tooltip.
- Render unassessed criteria on non-recipe follow-up runs as neutral `Not run` badges (reserving red `✕ Not proven` for failed/missing/weak verdicts or active publish gates), style calm `Not run` package status, and surface clickable read-only `Previously proven on <run> @ <sha> (N/M)` family proof notices in the acceptance panel.

## 0.38.0 - 2026-12-07

- Harden browser security: stop writing plaintext passwords to `document.cookie`, scope non-person auth cookies to `SameSite=Strict` session cookies, centralize HTML rendering behind a strict DOMPurify `SafeHtml` helper, remove raw `.innerHTML` sinks in `code-viewer`, and add a baseline `object-src 'none'; base-uri 'none'` CSP meta policy.
- Remove orphaned `chat-history-modal.ts` and `run-selector-styles.ts` modules and prune the unused `@xterm/addon-web-links` dependency.
- Graduate unified `Plan` surface (`Queue` | `Graph` | `Ideas`) out of Alpha with a pinned Slot Multiplexer Strip, AFK Mode toggle, collapsible AFK Digest card, deferred restore/parked run actions, and ADR-075 work-graph multiplex status badges (`Parked · CI watch`, `Restore queued`).
- Wire centralized feature flags (`Co-Pilot`, `Co-Pilot Overlay`, `Devices`, `Drops`, `Alpha & experimental screens`) into Command Center navigation, hash route guards, Command Palette, `⌘J` Co-Pilot Overlay, and a new Config > Settings Features panel with dependency hints, reset-to-defaults, remote override hooks, and seamless `farmslot:alpha-features` migration.
- Add a Clipboard & Artifacts view (`#clipboard`) to Command Center UI with kind/lane filters, search, short-lived signed artifact grants, sandboxed `<iframe sandbox="allow-scripts">` preview, and Open in new tab support.
- Make embedded `<native-session-view>` inside Slot View (`compact` worker layout) dramatically more compact by collapsing stacked status/journal/identity chrome into a single compact toolbar with inline working status, 1-click `Details` popover, inline `Saved journal` chip, suppressed duplicate run-progress strip, and a slimmer auto-growing single-row composer.
- Move the full-page `"Read saved output"` trigger into the header toolbar and tighten bar/identity/composer spacing so more conversation fits above the fold without disturbing fixed status/error row heights.
- Fix sticky `"Started with"` opening-prompt bleed-through by giving `.opening-prompt-card` a solid opaque surface background (`bgCard`), `z-index: 4`, edge-to-edge flush top alignment at `top: 0`, and a drop shadow.
- Add configurable contextual Quick Asks across Co-Pilot (overlay and full view), Native Sessions, and Terminal Workers, with localStorage persistence (`farmslot.quickAsks.v1`) and a Quick Asks manager inside Config > Settings.
- Add a `Soul` button and keyboard-accessible modal editor (`SOUL.md`) in the Command Center Co-Pilot header with Save, Reset to Default, byte counter, focus trap, and restart guidance.
- Add a `Memory (MEMORY.md)` tab inside the Command Center Co-Pilot Soul & Memory modal with a one-click Opt-in Memory toggle, live 4 KB budget bar, direct editor, Clear/Save actions, and `bootstrap.md` refresh status banners.
- Update Command Center Co-Pilot `MEMORY.md` modal copy and tests for the raised 16 KB curated memory limit.
- Add a unified Co-Pilot slide-over overlay drawer (`⌘J` / `Ctrl+J` or floating `✦ Co-Pilot` trigger) with automatic live screen context badge and attachment toggle, screen-aware quick-ask chips, copy link, and 1-tap expansion to full-screen Co-Pilot.
- Redesign the Dispatch screen into a full-width two-column responsive layout with progressive disclosure (`Customize options`), an inline project filter for large project lists, a right-hand Live Context Rail (target slot preview + Dispatch Queue), a clean header `Compare against a run` toggle replacing the top-of-page `"Comparison sibling"` banner, and per-user/per-client persisted preferred dispatch interface (`Farmslot Chat` vs `CLI Terminal`) synced live with Command Center Settings.
- Upgrade `<artifact-browser>` with shared `@farmslot/protocol/artifact-tree` directory tree logic, folder/file visual separation, file type badges, Expand all / Collapse all controls, and auto-reveal of selected paths; replace Slot View's truncated 12-card recipe artifact list with `<artifact-browser>`.
- Add `<farm-integration-maturity>` panel under `#config/maturity` and project Maturity tabs showing live L1-L5 badges, capability readiness pills, expandable gap details, next steps, and an unsent Co-Pilot `project-adopt` handoff button.
- feat(command-center): add direct `New session` launch on ready `#fleet` slots, `Manual` reservation badge with `Open session`/`Release` actions, `#fleet` quick status filter chips & search bar, and prompt-first `Keep held` default confirmation when closing a manual slot session (ADR-076 Phase 1).
- Add the Dispatch harness capability strip under the selected runner and `(Harness × Model)` grouping, badges, and harness filters in Command Center Evals.
- Add `<visual-card-viewer>` and wire `visual` interactive cards in Command Center with strictly sandboxed (`allow-scripts`-only) CSP iframes, auto-sizing, fullscreen modal, and click-to-annotate feedback dispatch.
- Replace the placeholder favicon with the Monolith F SVG/ICO/Apple Touch icon suite and add the Farmslot brand mark to the sidebar, onboarding, and sign-in screens.
- Add mid-turn Queue / Steer / Stop composer parity with a live queued follow-up strip in Native Chat, plus a live Context Fill meter pill and popover with one-tap Compact and New session here actions.
- Add native conversation display mode toggle (`quiet` / `standard` / `verbose`) with persisted localStorage preference, single-pill quiet turn summaries, composer slash-command menu (`/quiet`, `/standard`, `/verbose`, `/visual`, `/compact`), and a Conversation Artifacts drawer indexing all emitted interactive cards.
- Add collapsible pinned "Started with" opening prompt banner at the top of evicted native session timelines, backwards-compatible lazy opening-prompt resolution for older gateways, and an optional "Instructions" disclosure pill in the session identity bar when instruction sources or a system prompt are present.
- Add in-place queued follow-up editing (`Edit` inline textarea with `Cmd/Ctrl+Enter` save, `Escape` cancel, and inline conflict error feedback), `Clear all`, and a `Steer all (N)` queue header bar when 2+ follow-ups are queued on Native Sessions.
- Display the real queued prompt preview (with click-to-expand inline `<details>`, `"Other client"` origin chip, attachment count pill, truncation caption, and non-toggling Steer/Cancel controls) in Native Sessions instead of the opaque `"Queued follow-up from another client"` label, while preserving a graceful fallback with host-upgrade tooltip for older hosts.
- Upgrade Command Center native session context pill and popover to display live session cost (`$0.48`, `~$0.48 est.`, `$0.00 local`), cache efficiency percentage, full token breakdown, compaction count and reclaimed tokens, and subagent analytics from `@farmslot/protocol`.
- Render an isolated `<native-session-liveness-pill>` indicator (`Live`, `Running <tool>`, `Quiet`, `Waiting`, `Stale?`, `Last`) in the Command Center native session header backed by `@farmslot/protocol`'s `summarizeNativeSessionLiveness` / `deriveNativeSessionLivenessFromSummary` with a self-contained 10-second clock so the transcript view never re-renders on timer ticks.
- Surface discovered skills and runner-advertised slash commands in the native chat composer autocomplete menu and route `/compact` natively when supported by the active runner.
- Add raster image, XSS-safe SVG (`Preview | Source`), and byte-range-seekable audio/video previews with transparency canvas, zoom, and playback speed controls to the Native Workspace drawer, while deduplicating workspace error banners and preventing right-side action clipping.
- Add live active-subagents strip above the native session composer plus a pulsing header subagents pill and detail popover.
- Add optional `Session name` input on standalone native session launch and inline rename editing in the native session header.
- Upgrade the Native Workspace drawer (`<native-workspace>`) with expandable `<file-tree>` browsing and git-status badges, shared `Open in Cursor` / `VS Code` local and SSH-remote deep links, bounded per-session LRU caching with stale-while-revalidate and hover prefetch, throttled live refresh on tool/turn completion, an instant quick filter, and a collapsible drag-resizable file pane.
- Rename the Command Center shared hub navigation, panel, `#drops` route, and Command Palette entry (`Go to Drops`) to **Drops** while keeping `#clipboard` and `clipboard`/`clip` palette search keywords working seamlessly.
- feat(retrospective): render resolved retrospective decisions with distinct badges and labels for `'batch-extracted'`, `'accept'`, `'rework'`, and `'dismiss'` in Family Observability, pipeline decision tooltips, and assessment outcomes.
- Collapse the `#terminal` / `#sessions` Active Sessions browser into a compact single-row bar by default (persisted in `localStorage`) with an inline search input that auto-expands matching sessions, live `Needs input` / `Stalled` / `Running` status chips, a collapsed horizontal alert strip for untiled sessions needing attention, and scannable attention/stall dot and border indicators on toolbar slot selectors and tiled split panes.
- Surface custom native session names in the Command Center native session selector, header, pinned labels, and split-view session titles/search.
- Upgrade Command Center notifications with per-category routing, Watchlist-only focus mode, Snooze/DND controls, a bounded Recent Activity ring buffer + unread badge in the notification tray, live Co-Pilot reply/card and run completion/failure alerts, and an expanded Config > Settings Notifications card with permission status and test alert delivery.
- Unify Steer + Queue across all interruptible runners, add 1-click Steer on queued follow-ups, render a fresh live quiet-mode pill below assistant replies when post-reply tools keep running, and reuse `@farmslot/protocol`'s `isArchivableRun`.
- Add quick sidebar search and section filtering to Command Center Config so operators can filter machines, slot IDs, projects, and policy sections with live match count, clear button, Escape-to-clear, and empty state.
- Add 1-tap Blink compare mode (`B` shortcut + instant Before/After flip) in Command Center Media Lightbox and a header AC Progress & Quick-Jump Story Strip with `[` / `]` keyboard navigation in Evidence Reviewer.
- Upgrade Command Center diff review with hunk and file keyboard navigation (`j`/`k` hunks, `s` split/unified, `n`/`p` files, `v` viewed with auto-advance), per-file viewed progress bar and checkmarks, auto-collapse for lockfiles/generated diffs, and inline line review notes with Markdown batch copy.
- Add global `Cmd/Ctrl+K` Quick-Jump Command Palette (`<command-palette>`) with sidebar trigger (repurposing `⌘K` from the single-target Co-Pilot shortcut to quick-jump across views, active runs, slots, and actions), `Cmd/Ctrl+Shift+D` split-view side-drawer shortcut, and contextual quick-steer composer chips in Command Center UI.
- Add fingerprinted Vite entry asset detection (`ui-update-check`) with throttled focus/visibility (5 min) and periodic (15 min) polling (auto-disabled in Vite dev mode), plus a compact top-bar `<ui-update-pill>` reload pill in `<fleet-summary-bar>` when a newer Command Center UI build is available.
- Clarify worker transport selection copy in Command Center (`Interface` with `CLI Terminal` and `Farmslot Chat`) so both options clearly explain they run the selected runner's official harness.
- Surface execution node `unavailableReason` diagnostics on unavailable node pills and empty states in `<native-workspace-picker>`, and disable stale workspace rows while a node is unavailable.
- Bound inline tool-usage summaries to the top 8 truncated entries with an expandable full breakdown for legacy high-cardinality runs, and clearly style `stepsUnavailable` notices in the Cost per checklist step panel.
- Style the Command Center Co-Pilot overlay as a floating translucent frosted-glass panel over a light dismissible scrim with transparent chat host background and `min-height: 0` viewport fit so the underlying screen remains visible and responsive at all viewport heights.
- Allow `target="_blank"` links inside the Command Center Drops preview iframe to open in a new browser tab (`allow-popups allow-popups-to-escape-sandbox`) while preserving opaque-origin sandboxing.
- Harden `<clipboard-panel>` layout (`flex: 1` host and `minmax(0, 1fr)` grid row), move Drop artifact grant loading out of `render()` into `willUpdate()`/`updated()`, clear `grantKey` on disconnect, and surface an explicit fallback with "Open in new tab" when an older Desktop binary's `frame-src` CSP blocks inline framing.
- Deduplicate redundant `local` workspace pills and counts in `<native-workspace-picker>` when a connected named host node covers identical slot workspaces.
- Fold automatic bypass approvals, checklist plans, file-change summaries, and routine turn-completed banners in quiet and standard native chat modes while keeping denials, answers, proposals, and non-routine turn outcomes visible.
- Auto-select the live native worker tab in Command Center Sessions split-view when opening active native-transport runs instead of attempting a failing tmux `terminal.subscribe`.
- Add opt-in gateway compressed voice dictation (`VoiceDictationController`) to the native chat composer when gateway voice STT is enabled and browser `MediaRecorder` is available.
- Route out-of-workspace file link clicks in native sessions to read-only preview inside the Native Workspace drawer (`openExternalPath`) with `Slot: <slotId>` / `External · read-only` badges, full path display, editor deep-linking (`Open in Cursor` / `VS Code`), path copying, and external media streaming without disturbing the session file tree.
- Lazy-load non-default Command Center routes, modal overlays, Execution Plan tabs, expanded run pipelines, and pairing QR generation via a cached `lazy-views` registry, cutting cold-start JS (`index` + `start`) from 5,562 kB (1,398 kB gzip) to 1,216 kB (349 kB gzip), memoize `fleet-canvas` derived sync maps, and enforce a blocking `quality:bundle-budget` CI gate.
- Lazy-load Command Center fleet modals, non-default resource pressure views, shell pairing/version/Co-Pilot overlay drawers, notification tray popover, update/transfer banners, and background review-history prefetching while breaking boot-path barrel leaks and tightening `scripts/quality/bundle-budget.json` (`start-*.js` 959 kB -> 498 kB raw / 269 kB -> 142 kB gzip; total cold-start 1,218 kB -> 800 kB raw / 350 kB -> 241 kB gzip).
- Delegate duplicated formatters (`formatBytes`, `formatDuration`, `formatDurationMs`, `compareSemver`, `isVersionNewer`), native session UI models (artifacts, slash commands, display mode, streaming), recipe runner UI options, configuration reads, and unified diff parsing to shared `@farmslot/protocol` subpath exports.
- Delegate `utils/t3/{path,fileLinks,markdownLinks}.ts` and pure run resource-posture / gate domain logic in `run-detail-posture-renderers.ts` and `run-detail-posture-gate-renderers.ts` to shared `@farmslot/protocol/t3-links` and `@farmslot/protocol/run-posture` subpath exports.
- Decompose `components/chat/native-session-view.ts` (4,919 LOC) into a thin Lit host shell (`<= 350 LOC`) plus cohesive `<= 450 LOC` state, model, lifecycle/history/session/composer/card effects, and renderer modules under `components/chat/native-session-view/`, moving interactive card receipt storage into `utils/native-session-card-receipts.ts`.
- Decompose `components/app-shell.ts` (3,457 -> 418 LOC) into focused `<= 450 LOC` controllers, renderers, and `utils/app-shell-{storage,routing}.ts` helpers while removing `app-shell.ts` from the large-files, function-complexity, and layer-boundaries baselines.
- Decompose `components/runs/run-detail.ts` (3,148 -> 212 LOC) into focused `<= 450 LOC` controllers, renderers, and pinned-snapshot helpers while removing `run-detail.ts` from the large-files and function-complexity baselines.
- Delegate interactive card summary/seeding, execution plan filtering/labels, decision type labels, ops-dock sorting, and native run progress view-model logic to shared `@farmslot/protocol` and `@farmslot/review-dispatch` helpers.
- Route all remaining direct `localStorage` accesses across 11 UI components through typed `utils/storage.ts`, `utils/ui-preferences-storage.ts`, and `utils/terminal-split-storage.ts` helpers, driving `cc-component-no-direct-browser-globals` layer-boundary violations from 50 to 0 and removing 3 empty-catch swallowed-exception entries.
- Decompose `backlog-panel.ts` (3,769 LOC -> 321 LOC) into focused, single-responsibility controllers, selectors, renderers, and style modules under `components/backlog/backlog-panel/`, preserving `<backlog-panel>` custom element registration, reactive state, CSS styling, and runtime behavior while clearing its large-file and complexity baseline entries.
- Decompose `components/roadmap/roadmap-panel.ts` (2,948 -> 261 LOC) into cohesive `<= 380 LOC` style, model, controller, and renderer modules under `components/roadmap/roadmap-panel/`, removing `roadmap-panel.ts` from the large-files and function-complexity baselines while preserving all public APIs and runtime behavior.
- Decompose `split-view.ts` (1,945 LOC -> 234 LOC) and `terminal-view.ts` (1,678 LOC -> 180 LOC) into focused, single-responsibility controllers, selectors, renderers, and style modules under `components/terminal/split-view/` and `components/terminal/terminal-view/`, preserving `<terminal-split-view>` and `<terminal-view>` custom element registration, PR #2759 native-tab context selection, xterm.js/WS lifecycle, CSS styling, and runtime behavior while clearing their large-file and complexity baseline entries.
- Decompose `components/chat/native-interactive-card.ts` (2,622 LOC) into a thin Lit custom element shell (`<= 300 LOC`) plus cohesive, strictly acyclic style, model, action, lightbox, and card-mode renderer submodules under `components/chat/native-interactive-card/`.

## 0.37.0 - 2026-12-02

- feat: add contextual "Ask Co-Pilot" handoff buttons on `#decisions` cards and unhealthy `#fleet` machine, slot, and resource cards using structured sanitized prompts over `copilot-prompt-request`
- Replace native `<select>` dropdowns on `#copilot` and native session views with a reusable dark-themed `<sleek-select>` modal picker, fix `#copilot` dark-mode link and control contrast, and add a smart `<native-workspace-picker>` modal with single-node auto-selection, multi-node filter pills, and first-class arbitrary custom folder support.
- feat: add collapsible Live Active Operations & Decision Dock (`<copilot-ops-dock>`) inside Command Center Always-On Co-Pilot, reading cached runs and decisions via `resource-cache` with audited quick-action confirmation, inspect links, and Ask Co-Pilot prompt handoff
- feat: add Always-On Orchestrator Co-Pilot preset button (`Local Sparks · DeepSeek V4.1 Flash`), autostart safety tier selector, offline provider policy and fallback target inputs, and live fallback/skipped status badges
- Hide closed and failed standalone native sessions by default in Sessions and add a compact "Show closed (N)" toggle to reveal them on demand.
- Update Command Center `#devices` so clicking **All Running** opens running device panes in a paused standby state (preserving any panes already streaming) instead of immediately subscribing every pane at once, and add **Stream All** / **Pause All** toolbar controls alongside per-pane Stream/Pause toggles.
- Hide the per-project analytics summary strip on the Command Center Runs page so the runs list renders directly under the filter bar.
- Render `media` (authenticated thumbnail strip + lightbox), `diff` (stats + expandable unified hunks), `review-gate` (claims, cost, thumbnails, and safe chat-reply actions), and `confirm` (severity accent, step checklist, and optional edit note) cards in `<native-interactive-card>` and add all 4 fixtures to `#dev/interactive-cards`.
- Replace the token/password switch with one sign-in field that detects passwords, pairing codes and tokens, shows a username only when needed, and hides errors until a sign-in attempt.
- Add multimodal attachment support (file picker, clipboard paste, drag-and-drop, preview chips with upload progress, runner/model capability gating, and sent message attachment pills/thumbnails) to Command Center native chat.
- Render interactive `choice`, `dispatch`, and `navigate` cards with live Runner/Model/Effort pickers, typed semantic deep links, local Dismiss and derived Replaced states, upgraded blocking `question.requested` cards, and a Dev Harness showcase.
- feat: render a collapsible inline run checklist & step progress strip inside Command Center native run worker sessions using cached run and task progress observations and the canonical `<run-checklist-progress>` component
- Add independent left-sidebar pinning for standalone native LLM sessions and Co-Pilot, inline compact `<native-session-view compact>` panes in `#sessions` next to tmux terminals under Active Sessions, and Co-Pilot labeling with an Active/All filter in the Switch native session modal.
- feat: render collapsible live thinking drawers with auto-collapse, ANSI-stripped streaming tool output tails, inline compact tool diffs, grouped read/search activity folds, and per-turn telemetry pills in Command Center native sessions
- Added native tmux wheel scrolling (`terminal-view-scroll`) on pane-directed terminals (`inputDelivery === 'pane'`) in `terminal-view`: intercepts wheel events when xterm cannot scroll locally (alternate screen or `baseY === 0`) so xterm never synthesizes Up/Down arrow keys into the prompt, and forwards coalesced `terminal.worker.scroll` / `terminal.scroll` requests while leaving direct PTYs untouched.
- feat: replace jumping bottom-right file-transfer bar with a zero-layout-shift top-bar pill and anchored popover (`file-transfer-progress-banner` inside `fleet-summary-bar`), suppressing fleeting tiny writes while surfacing large, sustained, or failed transfers and preserving inline run-detail cards
- feat: rename Terminals to Sessions in Command Center, alias `#sessions` to `#terminal`, add `⌘K` Co-Pilot shortcut hint, and unify native sessions and active Co-Pilot into the Sessions view
- Preserve secure-first `wss://` candidate ranking in Command Center, preserve manual target checkbox edits while async candidates load, and enforce loopback-listen checks specifically for `directTls` candidates without breaking older gateways.
- Surface direct proof actions and inline screenshot proof thumbnails on Acceptance Criteria rows (`Watch proof · m:ss` seeking straight to timed video clips, clickable authenticated screenshot previews, and direct proof-step navigation for occurrence-only criteria) instead of hiding them behind `More`.
- Fix the unstyled first-connection onboarding screen and no-workspace-access fallback by rendering standalone onboarding and no-access styles directly inside those views, centering the onboarding container, and making `.onboarding-shell` scroll properly inside the fixed viewport.
- Render model-aware default effort labels (`Runner default · off`) and a non-reasoning hint in `<review-dispatch-picker>`, and render a muted standby info notice in `<stream-feed>` when a browser resource runs in headless mode.
- Show amber `Review failed` / `impl: fixed` badges, attribute review-step failures to the current failed reviewer attempt instead of the implementation runner, and surface direct `Retry review` actions on `review-failed` runs when the `review` step failed.
- Silenced automatic xterm.js terminal-capability query replies (DA1/DA2/DA3, DSR/CPR, DECRQM, XTVERSION, DECRQSS, OSC 4/10/11/12 while preserving mixed OSC color setters) in `terminal-view`, blocked client mouse/focus tracking DECSET modes (including stripping tracking parameters from mixed DECSET sequences) and outgoing protocol reports on pane-directed (`inputDelivery: 'pane'`) terminals, and sanitized clipboard paste control characters on both Cmd+V and native paste paths.
- Unblocked Command Center slot and workspace views when workspace observations report an expected read absence (such as historical runs that no longer own a slot or arming watches), settling `WorkspaceReads.read()` with `WorkspaceReadUnavailableError`, clearing the loading status while keeping `ready` false for mutation safety, and preserving the live cache subscription for later hydration.

## 0.36.14 - 2026-11-30

- The pool config page shows each slot's fixture overrides with an Override badge and edits `fixture_overrides` and `vars` in place.

## 0.36.13 - 2026-11-28

- Add Antigravity (`antigravity` / `agy`) to Command Center runner pickers and node model catalogs, auto-selecting Conversation transport and disabling Terminal transport for native-only runners.
- Stream retained run recordings and support seeking with short-lived playback URLs.
- Distinguish runner configuration refreshes from blocked settings in the native account picker and show the gateway’s reason.
- Keep the native message composer available after an approval mode change is confirmed, even while chat history catches up.
- Preparing a slot for a run from the load-run modal, the prepare popover, run detail or slot history sends the run's flow type and domain, so that prepare follows the run's context.
- Refresh package waits while the gateway waits for a worker still finishing its turn, instead of timing out first.

## 0.36.12 - 2026-11-25

- Eval and comparison runs carry an EVAL badge with their variant on run list rows and in the run detail header, and list after product runs (eval-only families after product families). The lane filter adds Hide evals.
- The eval-run predicate, badge text and product-first ordering now come from the shared protocol helpers that Companion also uses; behaviour is unchanged.
- Co-Pilot chat scrolls on short windows, including with Settings open, and a new pending approval scrolls into view with its title and buttons. The native session composer scrolls as a whole instead of squeezing pending requests (every native session view). The cache status and the file transfer bar sit below the content instead of covering the bottom of every view.
- The publish gate labels a fix the gateway accepted without a reviewer "fix accepted without re-review" instead of showing it as a pass.
- The run list and the fleet canvas read the task progress summary (done/total and the current step) instead of the full checklist. The fleet canvas expanded run panel reads the full checklist for that one slot, with the same slot and run as its row.
- Settings → LLM: the tier table cells are editable. An empty cell uses the built-in model shown in grey; Save tier models stores the overrides; text typed while a save is in flight is kept, and a failed save shows as an error.
- A review run's PR publication reads `Publishing…` until its receipt or an error lands, and Publish now is hidden meanwhile, so a pending post isn't duplicated.
- A child unit left open by a stopped or replaced reviewer reads "owner ended", muted and collapsed by default, instead of live running work.

## 0.36.11 - 2026-11-21

- Show the full execution timeline in evidence review, including setup and steps with no verified video position.
- Show the known run cost by phase, receipt coverage, and verified costs for individual review rounds.
- Show inclusive and self timing, criterion rollups, and unassigned time in composed recipe evidence.
- Show the active recipe flow in Run Detail while a recipe runs, before its first step completes.
- Keep worker terminals, Sessions layout and End session focus steady during inventory refreshes.

## 0.36.10 - 2026-11-19

- Show composed recipe calls and execution-qualified playback in run evidence.

## 0.36.9 - 2026-11-18

- Keep review holds and spent fix budgets amber in the Runs strip and pipeline graph.

## 0.36.8 - 2026-11-18

- Search inside saved logs, Markdown and JSON, then preview a matching original line and restore it from a shared link.
- Show “Worker finished” on stale blocked runs when Monitor was the last step to run and recorded completion.
- Show failed attempts, timestamps and recorded failure reasons inside the Review history round they belong to.
- Show how long a run has gone without progress after 20 minutes in Runs and the run sidebar. Keep operator waits clear of the stale label.

## 0.36.7 - 2026-11-18

- The checklist shows "Spent so far" (cost, tokens, tool calls, compactions) and a cost per step while a run works; the run-detail tool-usage panel shows compactions overall and per step.
- Add an explicit host terminal beside native conversations and preserve that choice across reloads without changing the selected worker.
- Show the active recorded child checklist beneath its parent progress in Run Detail, keeping parent and child counts separate.
- Let the dev Command Center listen beyond localhost when FARMSLOT_UI_HOST and FARMSLOT_UI_ALLOWED_HOSTS are set. Allowed hosts use the same filter as the gateway, so a leading-dot wildcard, a star, or a host:port entry is dropped. In dev, the gateway URL uses the page hostname and the gateway port.
- The run page (`#runs?run=`) shows "Spent so far" at the top of its step progress panel, and the cost in the panel summary while it is collapsed. The slot view keeps its own.
- Show high as the omitted PI effort on every dispatch picker.
- Keep Runs, slot workspaces, run details and pinned cards in place during unchanged background refreshes, and size empty status areas and run rows to their content.
- Restore the selected run detail's viewing position after refresh and respect the viewer's own scrolling.
- Clear checklist expansion choices when leaving a run so another run does not inherit its URL state.
- Preserve verified browser gateway selection across UI default changes and gateway restarts, restoring existing implicit device sign-ins.
- Keep History and Load run fixed in the slot header when run status and available actions change.
- Keep the slot workspace steady and quiet during refresh, with styled controls and delayed notices.
- Show the worker acknowledgement time above Run Detail checklist progress before the first checkbox is completed.

## 0.36.6 - 2026-11-16

- Keep expected missing or pending observations neutral across run and slot panels, while preserving real read and ledger parse errors.
- Co-Pilot Send, Stop and Dangerous start no longer fail with "Wait for a current read before acting." while live runs keep changing slots and workers: the action needs one successful status read after the click, and a read the gateway superseded is tried again.

## 0.36.5 - 2026-11-15

- Compare trial output, evidence and findings against the pre-review original, and export a self-contained HTML snapshot.
- Show benchmark results by problem type and model with separate original/merged verdicts and measured original-run usage.
- Native conversations render like T3 Code: fenced code is syntax-highlighted in a frame with its language, a wrap toggle and a copy button; each answer has a copy button; file paths in answers (`src/app.ts:42`, markdown links to files) are chips that open the file in the workspace panel at that line; Markdown files open rendered, with a raw toggle; workspace files, workspace diffs, turn diffs and tool diffs use the same highlighted viewer.
- Run detail shows the worker's tool calls next to Turns, and a "Cost per checklist step" panel with tool calls, tokens and wall time for each step.
- Keep the acceptance panel neutral before a worker watch exists during preparation; retain genuine ledger errors and missing-watch failures after dispatch.
- Distinguish an empty operation log from an unavailable file and avoid showing an empty-output message alongside a read error.
- Keep acceptance criteria readable in one list, show a quiet preparation state before the task exists, and omit empty assessment tallies.
- Show retained publication errors in the review gate and saved review, and clear the notice when publication succeeds.
- Keep saved artifact filters editable on small inventories and keep selected zero-count type chips visible so empty results can be reset.

## 0.36.4 - 2026-11-15

- Work-graph details, the dispatch queue, the review sequence, and assigned and selected queue cards use the same reasoning-effort label as the run list. A blank effort reads "default".

## 0.36.3 - 2026-11-14

- A run file that fails to load is no longer requested again on every render. It loads again when the run or file link changes, when the view opens again, or when the gateway connection comes back.

## 0.36.2 - 2026-11-13

- Expand checklist step titles to read their instructions, collapsed by default.
- Show implementation and review costs, shared-session labels, and reasons for incomplete family pricing.
- Park local commits and dirty work before slot resets, with scoped list/restore and a bounded fleet summary.
- Show reviewer, model, recorded duration and generation cost in review-chain rows, with a wrapping layout on narrow screens.
- Show retained review machine, slot and checkout placement in run details and reviewer sessions.
- The acceptance panel renders proof steps from the shared run evidence view-model, the same projection `farmslot recipe view` reads.
- Launch default eval candidates with the configured project template instead of a fixed worker path.
- Offer a fresh review chain in PR review setup through the shared picker.
- Show whether the visible view is synced, syncing, or using timestamped cached data while persistence recovers.
- Prepare, Force Reset and Force Refresh in the slot actions panel are disabled while the fleet is stale, like the panel's other actions.
- The store notice counts a fleet or PR list catch-up ("Syncing 20 of 107") and updates as each page lands.
- Streaming native chat stays smooth in long conversations: a delta renders and sanitizes only the message block it extends, and unchanged messages are not drawn again.
- Lists read the smaller `run.list` rows. The runs list evidence chips and the eval catalog preview use the gateway's evidence summary, or compute it from a row cached before the change; the catalog shows the same numbers as before. Run detail paints its header region (source status, ref, status, tickets, tags, actions, title) from the list row while `run.get` loads, in the same layout as the loaded page with actions disabled until the detail is ready, and the fleet map's expanded slot shows the row's mini pipeline until the full pipeline's detail arrives.

## 0.36.1 - 2026-11-08

- Map proof-eval candidates to QA execution and preserve their frozen QA selection in queued cells.
- Show the actual offline-storage notice and its failure reason.

## 0.36.0 - 2026-11-07

- Use registered ACP agents with the native model and effort picker, audited tool approvals and file diffs.

## 0.35.0 - 2026-11-07

- Use the shared live native conversation stream for native sessions and the Co-Pilot home, with an explicit launcher and saved conversation history.
- Keep Co-Pilot settings and unsaved choices stable during background reads, require a fresh read before actions, and explain the gateway update needed for native conversations.
- Show authoritative peer compatibility and declared refusal reasons without recomputing version equality.

## 0.34.0 - 2026-11-06

- Keep review refresh pending until the gateway responds and preserve the operator page across development-stack restarts.
- Choose ask or bypass tool approvals at native launch or between turns; keep non-Git Files and Changes usable.

## 0.33.0 - 2026-11-06

- Show every family session, canonical token and known-cost totals, model and runner breakdowns, cumulative run accounting and review/fix timing, with explicit missing history, pricing and round-cost boundaries.
- Measure shared RPC and offline cache performance, with authenticated diagnostics and action budgets.
- Restore selectable display choices from shared URL state and preload review-round reports and diffs without warnings for uncaptured artifacts.
- Refresh final review-fix progress at the gate and stop elapsed timers for completed checklist work.
- Keep slow current-run reads pending through the shared budget instead of pausing publication actions after the generic 15-second deadline.
- Preserve sidebar expansion and width in URL navigation, and keep disconnected worker sources quiet in pinned workspaces.
- Keep review Post confirmation through unchanged background refreshes and stop automatic artifact sync while a review-posting decision is open.
- Open release review for selected eligible slots from the shown fleet while a fresh read is pending. Release still requires current workspace inspection.
- Keep native launch errors concise, settings under Advanced, and controls within narrow panels.
- Fit run terminals to their panels, refit on resize and load xterm’s complete styles so measurement glyphs stay hidden. Progress notices are quiet without a source and use one short failure line with a shared styled Retry.
- Show gateway outages without moving saved content, and reconnect after transient authentication timeouts or focus/network changes.
- Reuse held review source and request missing files through batched reads.

## 0.32.0 - 2026-11-04

- Keep custom native working directories on the selected execution target and default them to its reported home.
- Start native conversations from a prompt, a filtered workspace or custom directory on a catalogued machine, and shared harness/model/effort controls.
- Start regular terminals or native sessions from Terminals with URLs that reopen the selection, and default Co-Pilot to native while keeping tmux selectable.
- Keep run artifact filters and file previews in the URL so reopened links restore the chosen view.
- Native Chat shows native ownership denials immediately with their cause, instead of presenting an authorized-connection refusal as Reconnecting.
- Group each review with its following fix and remove the duplicate acceptance-criteria collapse.
- Share durable offline storage across Command Center tabs, including reloads and closing the first tab, without a memory-fallback notice.

## 0.31.0 - 2026-11-03

- A run's results card button that re-pulls the run's files from its slot (`run.refreshMirror`) is now called Sync artifacts, as in the slot view (was Refresh output). Both carry the tooltip "Pull this run's latest files from its slot". A slot release no longer copies files back (F313), so this is how to pick up files that changed after completion. When the slot no longer holds the run's task, the results-card button is disabled with "Slot released; files were synced at <time>". Both buttons share one request, which stays open while the copy reports progress. Before, the results card gave up after 120 s, while a changed 882 MB package needs about 7 minutes at 2 MB/s. The pipeline's finalize node no longer shows release artifact copies.
- Native chat and dispatch enable "Node default account" without waiting for the node's profile list; a pending or failed read only affects the profile choices, and its error shows beside the picker. A selected profile still waits for its login status. The add control reads "Add another account" (ADR-057 Amendment 11).
- The Runs list's Runner / model cell names the worker's effort when a record has it (`grok/grok-4.7 · medium`); runs without one show runner and model as before.
- The evidence review's criteria list and each criterion's moment come from the shared `evidenceReviewToc` (`@farmslot/adapter-sdk/evidence`), the same table of contents Companion shows. No visible change.
- AC rows name the recording their verdict comes from. After a re-recording, the gate's older evidence reads "Evidence replaced" instead of red "Not proven" or an invalid package next to passing steps.
- A plan-mode native conversation's proposed plan has an Implement button: it starts a new session on the same runner and directory in default mode, sends it the plan to carry out, and opens it. Codex stays in plan mode within a conversation, so the plan runs in a new one.
- A slot terminal can hand selected output to its native conversation: in Select mode, "Add to <conversation>" puts the selection in that conversation's message as a code block and opens it. Nothing is sent until the reader sends it.
- A native conversation shows what each finished turn changed in a Git working tree ("Changed 3 files · +12 −4"), and each file opens its diff for that turn. Sessions on an older native host show nothing new.
- A native conversation on a runner that can take a message mid-turn (Codex) has a Steer button next to "Queue message": while a turn runs, it adds your message to that turn instead of waiting for the next. Its label reads "Added to the running turn". The composer frees as soon as the runner accepted your message and the conversation shows it, so you can steer or queue while your own turn runs.
- A native conversation shows a Codex or ACP runner's plan: its checklist inside the turn, updated as the runner works and folded to "3 of 5 steps" when the turn ends (unless you watched it run), and a proposed plan as a card with a Copy plan button.
- A native message queued for the next turn has an Edit button that takes it out of the queue and back into the composer, so you can change it and send it again. Sessions on an older native host show no button.
- A link in a chat or native conversation message opens in a new tab instead of replacing Command Center.
- A queued native message the session never took (it was closed meanwhile) goes back to the composer, ahead of anything typed since, instead of disappearing. The sent message's label shows its delivery state, such as "Queued for the next turn", instead of a fixed "Delivery unconfirmed".
- A native conversation's unconfirmed message follows the shared client-cache rule for when the conversation shows it, as Companion does.
- A native command's output keeps a terminal hyperlink's text and everything after it, which were dropped up to the last link.
- The native composer's Send / Queue message choice comes from the shared client-cache rule that Companion now uses too.
- A native conversation names tool calls by what they do, "Run npm test", "Change a.ts, b.ts" or "Read a.ts", in the tool row and the working status, instead of runner names such as `commandExecution`. A command's details show the command and the last 10 lines it printed, with its raw input and output one tap away.
- A resolved approval or question stays in the native conversation: "Approved: rm -r build", "Declined: …", "Answered: Which file? → a.ts", or "Resolved: …" when the session's host did not record the decision.
- Collapsing a long message (Show less) or a turn's tool calls in a native conversation keeps its button where you saw it, instead of the content above shrinking it out of view.
- A family with no runs, such as a reference-only eval, shows no "Open latest run" link.
- A finished turn's tool calls in a native conversation fold behind one row at the end of the turn, "Worked for 4m 12s · 6 tools", that opens them in place. A turn you watched run stays open, with any tool you opened still open.
- Chat messages (native conversations, the chat panel and worker history) render markdown through the shared sanitized renderer: lists, links, fenced code with its language, tables. A tag written in a message, such as `<details>`, shows as text instead of being rendered, and an image shows as a link, so a message never makes the page load a URL by itself. An image inside a link, even wrapped in bold or italics, shows as that link's text; a badge with no alt text and nothing else in its link shows the link's URL.
- While a native session runs a turn, its status row shows how long it has worked and the tool it runs now ("Working · 1m 12s · Bash") instead of "Live · running".
- Wait for a written task before reading or showing its acceptance criteria, slot-free reviews included, and hold their collapsed row on the run page from write-task until they load, so they arrive without a jump. Real read failures still show.
- A long message in a native conversation, such as a worker's dispatch prompt, shows its first lines with "Show all · N lines" instead of filling the transcript.
- Scrolled up in a native conversation, a "Latest" button at the bottom of the transcript jumps back to the end and follows again; it counts entries that arrive meanwhile ("Latest · 2 new"). Your place is kept until you tap it.
- The Companion pairing QR comes with its pair link: Open in Companion, Copy link and Copy adb command (`adb shell am start` for a device on adb), for the production, preview or development build. Same code and expiry as the QR; when the code expires, the QR and link give way to a note.
- Native conversation messages no longer start with a blank line and an indent. Line breaks and spacing inside a message stay as written.
- The native conversation takes its transcript, delivery label and input-lock helpers from the shared client cache instead of its own copy. No behaviour change.
- The native conversation message box, Send / Queue message and request answers no longer lock, dropping what you were typing, each time a streaming worker writes. They follow the same rule as other held data and wait for a current read only while history is saved: restored from storage, offline, after a failed read, or reads superseded for 60 s.
- Open worker conversations on request, remember their disclosure state, and keep reconnect/history status in one stable row.
- Alert only for current needs-you conditions. Completed dispatches stay in their current slot/run views and monitor violations stay in history; neither produces an informational browser alert.
- Keep read errors and saved ages in one notification tray with a fixed-height attention strip; current decisions clear and recur without repeated alerts or moving the page. Keep saved-gate text in one reserved row and reserve Evals status space through pending reads.
- A live native conversation follows new output again while you are at the end of it, and opens at its latest message. Scrolling up still keeps your place.
- Keep loaded native history while a healthy source change refreshes the read; report real observation failures separately.
- Run writes reread the run lists and the decision inbox at most every 30 s, so a busy farm no longer rereads them at every write. A decision raised, answered or changed anywhere rereads the inbox at once. Actions do not wait for that reread: dispatch, conflict cancel, inbox answers, run list actions, archive and the slot load dialog stay enabled while held data only waits for it, read the list first, and act only on a current reply and on what was chosen at the click (selection, dialog, dispatch form and comparison mode, cleanup preview); archive rereads before each run and stops the batch if the lists do not come back current. The comparison baseline picker, which selects only from a current list, still rereads each run change while it is open. The saved-data notices in the inbox, the slot load dialog and the terminal worktree panel show only for saved data (offline or a failed read), not during that wait.
- Saved-age notices (gateway update, runs, checklists, fleet, nodes, slot progress) no longer flash while a reread is in flight; they show while disconnected, after a failed read, or while the gateway's source check is out of date. A read refused because its source changed mid-read counts as failed only once reads have kept being refused for 60 s. The update banner shows its saved line only beside the Update button. On the fleet page, slow or failed progress reads share one line with one Retry; slots with three failed reads in a row are named there as an alert.
- Fewer gateway reads on a busy farm: the copilot panel reads the copilot status only while it is open, and the fleet page reads runner seats for the machines it shows, so a slot change no longer rereads them.
- Show finished workers waiting for their monitor from current checklist timing, keep unavailable progress neutral, and wrap the reason.
- Require ticket problem text for eval trials and mark invalid or contaminated packages as excluded from comparison.
- Screens read from the local store; only commands and the ADR-071 Amendment 2 exceptions reach the gateway, and CI fails on any other gateway read. Synced run diffs open every changed file without per-file loaders.
- Run detail puts the pipeline canvas first, then current progress, mirrored artifacts, acceptance criteria and the terminal. Panels remember each viewer's open/closed choices locally. The artifact explorer works during active runs and refreshes the mirror in the background at most once every 20 seconds while open. Automatic refresh pauses at result and human-review gates; manual Sync stays available.
- The dispatch wizard no longer preselects a multi-app project's first app. With a slot pinned, the app pill defaults to that slot's own app; with nothing pinned, a dispatch names an app only when the operator picks one, and the selected slot's binding decides otherwise. Before, a Sherpa slot pinned with the pill untouched was sent apps/playground (F306).
- An app binding mismatch decision shows on the run pipeline's find-slot step instead of at complete (F306).
- Fleet now opens as a table; `?view=card` still shows cards. A card choice remembered from before this change lapses once, and a later toggle is remembered again. Each table row has a checkbox, with a select-all per machine. The toolbar's one bulk action, **Release and update to main**, opens the existing release review for the selected rows that are still visible and never widens to unselected slots. With nothing selected, a selection the filters hide, or a saved fleet still waiting for a current read, it is disabled, and the reason shows as text beside it. The selection clears once a release has run, even after the review inspects again. Selecting rows never moves the table, and the toolbar wraps rather than clipping the action. The review names in one line the slots whose unpushed or uncommitted work the bulk release skips. Cards lose their per-slot release button and the "unknown · Unowned · Behind main unknown" line. Cards and the table's new Behind column show how far a slot is behind main only when a current observation knows it and the slot is actually behind; the review keeps "0 behind main". The card line and the table cell have a fixed size that clips with the full text on hover, so a distance arriving never moves the layout. A cold load draws table rows rather than cards.
- HTML report videos open in the authenticated player with working playback and seeking. Empty evidence packages show an Evidence heading without a false 0/0 acceptance count; actual evidence errors remain visible.
- Run detail no longer shows "ledger unreadable: The file observation changed during this read" under Acceptance criteria. The gateway refuses a read whose file changed while it ran and has already queued the reread, so the panel keeps the ledger it holds, or keeps waiting for one, and names a failure only after reads have kept failing for 60 seconds, as the run list does.
- `runHasTrimmedDetail` moves to `@farmslot/protocol` so Command Center and Companion share one definition. Command Center had no caller, so nothing changes on screen.
- Play criterion recordings that have no measured timeline and show same-attempt screenshots as explicitly unbound inspection context.
- The fleet release review says before a release that an ownerless slot's unpushed commits will be parked under `refs/farmslot/parked`, and afterwards shows where they went.
- Run detail hides empty progress and transfer panels, groups chronological review rounds with their fixes, and labels the task estimate with its purpose.
- The Dispatch model picker loads Pi and OpenCode models without "Show model catalog", from the offline cache first. Models are grouped by provider (Consensys LiteLLM, xAI, Anthropic, Local), a model only some nodes have says which ("macpro only"), and "Loading models…" holds the row until the catalog arrives. The native session picker lists the models of the node the session will run on, and Dispatch candidate rows on a node without the chosen Pi or OpenCode model show as ineligible.
- Show stored Dispatch candidates while live availability refreshes, retain them on a read failure, and reuse cached ticket matching after its first lookup.
- After a slot release, Sync artifacts no longer reports a failed sync as a good one. A failed sync also stamps the run's capture time, so the disabled button now says "Slot released; the last sync, at <time>, failed". The slot view's Sync artifacts is disabled with the same reason once the slot the linked run came from no longer holds its task, including a run loaded from another slot. Before, it stayed enabled and the sync failed (F313 follow-up).

## 0.30.1 - 2026-10-29

- On gateways with version lists, the run list's total and filtered counts cover every live run, even while some rows are still loading or were not stored offline. The run list exposes its read state as `data-runs-status` and `data-runs-observed-at` for proofs and the reconnect baseline.
- Edit slot workspace files when the gateway advertises conditional writes. Each save carries the hash it read and the slot's run; on a conflict you keep yours or theirs. Unsaved edits stay on the device as drafts for up to 30 days. The editor is read-only, with the reason shown, when the host, hash, encoding, run or connection rules editing out. Sign-out shows the unsaved count before deleting drafts, and when another user connects the previous user's drafts are deleted with a notice. Workspace diffs read the held active-run diff offline, and review workspaces pass the review digest.
- The owner tab prefetches pending gates, then active runs, into the persistent store and pauses while hidden. Gate package diffs and evidence images open from held content offline; live reads are shown and stored only when their bytes match `diffHash` or the manifest `sha256`, and a mismatch says so instead of loading the same file.
- PR details, slot PR links, review threads, runner seats, model catalogs and visible models update from shared gateway observations; Check GitHub, seat Refresh and CI-timeout checks stay explicit (seat Refresh is disabled offline), a failed slot PR lookup no longer stalls changed files, and the page-local seat and visible-model caches are removed.
- Observe gateway versions and checkout progress through the shared cache, retaining explicit remote checks and current-state update guards.
- Share PR dashboard, GitHub account, terminal-run and dispatch-profile observations, preserving explicit upstream checks, selections and current-owner validation.
- Read review and ready-workspace diffs, review history and finding source through the shared workspace cache; saved reviews keep their frozen commit reads. CI watch status and terminal slot facts come from shared observations instead of event payloads.
- Use shared worker inventory observations for pinned workspaces and split terminals, retaining saved selections and disabling actions while stale or unavailable.
- Show current-checklist progress on fleet cards, slot workspaces and terminals too. All progress readers and selected-step history share persisted queries, retain read errors and saved age offline, and follow changes without per-view polling.
- Keep backlog, roadmap, work graphs, queue and project observations readable offline with saved age and current-read action guards. Pool JSON editors, configuration forms and choices follow source notifications while preserving unsaved drafts and command acknowledgements, including after provider and policy saves. Configuration retries only failed reads; malformed project and provider-registration sources retain saved facts with a visible error and disabled writes.
- Observe PR automation, assessments, analytics and the shared copilot through the client cache. Retain stale PR data on transport loss and require current observations before actions. PR configuration retries only failed reads in management and per-PR views; healthy configuration needs no Refresh. Triage prerequisite views follow selected evaluation receipt changes without Refresh, with Retry shown only for read errors. Assessment history and expanded run outcomes follow updates and retention expiry without panel polling. Analytics follows source writes, offers Retry for read errors and keeps an explicit relative time-window update.
- Initialize SQLite resource storage after first paint, with one owner tab, a visible memory fallback and verified identity handling. Sources, fleet, node inventories, runtime capabilities, worker checklist progress, run lists, load-run dialogs, slot history and workspace run context, publication and review gates, saved reviews, full run details, comparisons and baseline pickers, family views and decision inboxes retain saved observations offline with their age, disable stale actions and follow live change notifications. Review curation survives metadata refreshes; command failures remain visible and interrupted replies keep their original owner. Recipe output stays with its run and invocation; a disconnect reports uncertain delivery before another replay. Missing run details evict their saved copy, and recipe inventories update when mirrored artifacts arrive. Slot workspaces follow fleet lifecycle changes and drop copied facts when a slot or authority disappears. A reconnect clears saved run data before reads when the account lost its role while the client was closed.
- Keep the last 200 conversation messages for ten sessions in the shared offline store, with saved age, read retries and disabled stale controls. Restore both workspace types offline and keep conversation controls visible beside a scrolling transcript.
- Keep the run Tickets row for ticket references; the PR link remains in Links.

## 0.30.0 - 2026-10-27

- Make criterion Confirm, Skip and Undo immediate, retain drafts across reload, and show clear gate statuses, full criterion text and accurate loading counts.

- Show saved gate details and fleet recovery rows while current readiness refreshes, keep slow reads local, and load source diffs when opened.

- Open shared Companion links in Command Center after checking the configured gateway binding, with an exact supported selection or an unavailable reason.

- Show slot publication, owner and distance behind main, with one release-and-update action and safe bulk release in the fleet view.

- Show derived acceptance sources, inherited proof and pending instructions, and retain message identities across steering retries.

- Keep expected inherited modes from triggering a baseline warning on CI-watch follow-ups.

- Show check counts, failures, next poll and time left on CI-watch run cards and pipelines.

- Show muted step durations and live elapsed time in Worker progress.

- Show each run source and covered ticket once as compact inline Jira/PR links; show shared total and current-step elapsed time on the existing metadata line.

- Open the retained reviewer from every review workspace and keep Post disabled after a failed review refresh.

- Show one combined findings and evidence approval with both scopes and one written reason.

- Find runs by every covered Jira key and show editable operator ticket links in run detail.

- Show current-checklist progress beneath the pipeline in run lists and detail.

- Resume the blocked worker through the gateway’s validated recovery action, including held review fixes.
- Show native conversations beside slot terminals, keep open review gates visible, and reuse one structured review and fix timeline throughout run views.

- Show round reviewers, modes, timings, findings and fix deltas on review steps through the shared history model.

- Selecting a review line comment reveals and highlights its exact source line with the inline comment, including while the editor loads. Shareable URLs restore its file, line, finding and reviewed revision; unavailable lines never attach to the end of a file.

- Run terminal controls and Open in Slot View select the same current reviewer or worker as Companion; finished runs show a disabled terminal action with a reason.
- Publication blockers show finding details and their actions inline, including the current review round. WARM locks retained reviewer settings and keeps refusals in the dialog. Evidence judgments stay pending until the gateway responds.
- Failed runs stay in Active until archived, including failures without resources. A settled failure still allows a new dispatch.
- The run canvas marks the current fix worker or reviewer as the only running node, with elapsed time and an activity header. Completed reviews are marked done; node details stay within their bounds or tooltips. Ordinary review flows retain their real running node.

- A gate that is not ready shows What's blocking publish at the top, with one plain action per blocker: Skip this criterion… (a criterion with a missing, weak or failed verdict), Accept findings and publish… (opens the accept form with its reason), Give it another round (spent review rounds; asks what the next round should check). Mark untestable is now Skip this criterion… everywhere, with a styled reason sheet and a clear Skip AC-n confirm instead of a raw button and textarea. A criterion's state (Needs a check, Proven, Issue) reads as a status badge rather than a button.

## 0.29.0 - 2026-10-21

- The gate's Request Review preselects each row runner's latest available review in WARM and says why a row stays COLD. The review timeline shows why a review ran a delta-scoped COLD and the ranges it compared.
- The publication gate offers Accept Review Findings and Publish under More actions when the gateway allows it: it lists the open findings and asks for the reason before publishing.
- Run detail's All files opens the criterion's gallery in run detail, also on a run with a gate, and the gallery replaces the review in the link, so a reload or a shared link opens the gallery. A review opens on its evidence's own recording when the opened video comes from another recipe run (run detail's recording on a gate), so step markers match.
- The publication gate shows one tab bar, with Diff, Input, Recipe and Learnings beside the main tabs instead of under "More views", and its tab content fills the panel instead of stopping at 640px (the docked panel no longer cuts off the bottom). Acceptance criteria open with one toggle, and each check is its own row: result, intent and Details. Recipe proof steps are grouped by the criterion they prove, with the remaining steps in one group, instead of one flat list (410 steps on TAT-4145). The Evidence and Criteria tabs are one Evidence tab: the criteria with Review evidence, then the files to include in the PR. The criteria show even when the package has no evidence files. Checks & history shows the review history in the tab, chronological or by reviewer, instead of behind a Review history button, and the tab scrolls. Each review check carries its runner's color, and its rounds and fixes form a strip: choosing one shows that round's card (its worker fix, findings and files), the latest by default, instead of every round expanded. A checked criterion shows Change verdict only when its verdict can still change (it showed an empty Change).
- Run files open in a file browser: folder tree, search, type filters (with a new Logs type), repeated check attempts grouped into one row, pinned Report, Review, Learnings and Diff, and a side preview when the list is at least 720px wide, or a preview panel over the list when it is narrower. It works from the keyboard and at phone width.
- A criterion's evidence opens a full-screen review from anywhere (Review evidence, a screenshot, Play proof, the gate's Evidence tab, including its proof file links), on the file chosen: the criteria on the left in video or criterion order, each with its screenshots and its proof steps with their times; the recording or the chosen screenshot in the main view, with the criterion's clips marked on the timeline; a step jumps to its moment and shows what it checked. The gallery's "Full review" button returns to it. The viewer fills embedded panes and Maximize (video was capped at 68% of the window height), and screenshots and video gain Fullscreen (`f`), zoom and pan, including scroll-to-zoom at the pointer. The URL follows the criterion, file, time (a pause, scrub or frame step included) and open step details in view, so a copied link reopens the same view, and a link pasted while the review is open moves it there. When run detail shows a publication gate, open or saved, the gate's review is the only one: it opens review links, and run detail's own criteria and pipeline open it too. A proof step's Details button, in the review and in a criterion's checks, opens what the step checked (result, intent, action, node and checked values) instead of raw `assert:` text under it. The criteria pane can be resized by dragging or with the arrow keys, and the chosen criterion shows its full text. Images show a placeholder while they load instead of a broken-image flash. Run detail lists results, the gate and the saved gate evidence right under the run details.
- Run detail shows where the work came from (Jira ticket, GitHub issue or backlog item), linked once the gateway has resolved the link.
- A gateway restart or network drop keeps the workspace on screen instead of returning to the setup screen; runs, run detail and the fleet show `Reconnecting… showing last snapshot`. The workspace still clears when the account or its credentials change.
- Submitting a gate decision now waits for the gateway's answer, a refusal included, for up to 10 minutes. After 15 s it says it is still waiting, and the buttons stay disabled meanwhile. If no answer comes, or a request fails after the decision was already applied, Command Center reads the run and reports what the gateway recorded: applied, resolved with another action, not applied, or unknown. A reply for a gate the view no longer shows is dropped. Before, an approval the gateway applied after 15 s read 'Failed to submit decision: Request run.resolveDecision timed out after 15000ms' (TAT-4145 run bda11b1a, gate 5bc9ef11).

## 0.28.0 - 2026-10-20

- The ready workspace, its publication gate and the evidence view show the reason a person can act on, for example `Review rounds spent: 4 issues open`, instead of 'Fix and pass review' when fixing is not offered.
- The runs list status badge shows `Needs your decision` for a run waiting at its open human gate, instead of `blocked`, and the Lifecycle column is wide enough for it. The run header shows the gate's readiness reason, and the pipeline's gate node keeps its waiting look with that reason as its tooltip.

## 0.27.0 - 2026-10-19

- Cleanup waits as long as a slot release for each run it archives, since archiving a cancelled run releases the slot it kept.
- The publication gate's review-round line adds the reviewer attempts that ended without a verdict once there is one, for example `Review rounds 4/5 · 1/3 no-verdict`.

## 0.26.0 - 2026-10-19

- A cancelled run that still holds its slot shows it on the run page with Replay from <step> and Release slot side by side, and the fleet card and list row read "held by cancelled run <id>" with Release slot, so a kept slot is not forgotten. Release resets the checkout, as deleting the run does, after a second click to confirm; a refusal shows its reason. Deleting a run, or several, now waits as long as a slot release, as archive does.
- A blocked run shows its reason and the step it stopped at. The run detail badge and the run list read `Blocked: <reason>` on one line (on its own row at phone width), and the step it stopped at is amber with `! blocked`, with the reason on hover and in the step inspector. Before, it showed a done monitor with every later step skipped, which read as finished.

## 0.25.0 - 2026-10-19

- The evidence preview reads a `review` criterion as "Checked in review" or "Awaiting code review" instead of its raw verdict (ADR-062 Amendment 18).

## 0.24.0 - 2026-10-19

- A run that needs a decision shows it in run detail: why it stopped, its findings or refused prerequisite, what it delivered, and three actions. Send back for another fix, Accept (needs a written reason; publishes nothing) and Close. An action that can't be taken stays visible with the reason. The held output review's evidence sits under the decision. The Decisions inbox links a result decision to its run and no longer lists the held output review. Cancel is hidden on a held run (the gateway refuses it; Close ends the run). Its results card says the worker delivered the result and it waits for a decision, without repeating the stop reason; once accepted it says so, with the written reason. The run list says Needs decision, and the sidebar Decisions count matches the inbox.
- Run page: a run that is still working no longer shows its evidence as Invalid before the worker finishes, and the page reads the run's evidence again once the run retains it. A criterion row shows More and Review evidence only when they have something to open, and while nothing is assessed the acceptance panel shows only its counts line, a 44 px row, with the list on demand. More shows a criterion's untimed or outside-recording timing, as Companion does. A failed worker command while the run is still working reads as one state, `Failed · worker continuing`. The Variant tag warns of an engine mismatch only when it names a runner or model other than the dispatched one, so `opus` on claude/opus, `grok` on grok/grok-4.7 and `luna-6` on codex/gpt-6-luna no longer warn.
- WebP stills (ADR-062 Amendment 17) show as images in the artifact grid, lightbox, evidence preview, slot recipe evidence, family and eval views, like PNG stills.

## 0.23.0 - 2026-10-18

- The idle resource cleanup preview states that a disabled slot's running resources are included; manual, active, held, working and current-run slots stay excluded.
- The sidebar Runs badge counts exactly the Runs Active tab, including its global project and machine filters. The compare picker's family active count, the dispatch wizard's duplicate-run warning and slot summary, and the pinned slot's fallback run use the same active rule, and family grading waits until a run is no longer active.
- Sources detail rows no longer repeat the controls' `data-source-id`.
- Count a family's active runs with the shared active rule, and load every active run for the terminal's Active Runs and pinned views instead of the newest 1000 runs.
- Read the run results card, acceptance tally, report link resolution, web-link check and artifact HTML policy from the shared review-dispatch view model, which Companion now renders too. The output for real reports is unchanged; a malformed web link (no host, or credentials hidden behind a backslash) now loses its link instead of opening.

## 0.22.0 - 2026-10-17

- List active runs with the rule Companion and `run.list` `active` use: a failed run stays in Active only while it still holds its slot. The Active count follows the global filters, machine filters use the fleet's slot machine, and runs older than the loaded page still appear while active.
- Show Send back to agent as the gate's primary action and label Send back reasons apart from PR feedback.
- Sources panel updates itself from the gateway's source revision: no Refresh, hidden when nothing is configured or pinned, and one summary line with details on demand.
- Withhold publication approval while review findings or a fix remain unresolved, and show the shared review status until the fixed head passes review.
- Show the shared no-code-review warning at publication gates.
- Keep async gate and panel layouts stable with component-specific skeletons and visible retries after loading errors.
- Use compact shared acceptance rows, inline judgment progress and evidence-first gate tabs with a persistent approval action; keep supporting details on demand.

## 0.21.0 - 2026-10-16

- Separate publication status, AC judgments, attestation and actions into readable sections.
- Load inline Markdown evidence through authenticated headers in PR previews, reports and other review views, without credentials in media URLs.
- Remember person sign-ins through gateway device sessions, list signed-in devices and revoke confirmed sign-outs without storing access tokens. Existing person logins require one fresh sign-in after this upgrade; the existing unrevoked credential still works.
- Open the retained reviewer conversation directly on slot-free reviews and distinguish it from the worktree shell.
- Show selected AC proof first and collapse supporting files behind raw-artifact controls in run reviews.
- Show WARM/COLD review mode as visible segmented buttons beside the shared execution choices.
- Keep report and evidence links bound to their gateway-retained snapshot, including read-only stale reports.
- Show one recording timeline chip per AC or setup/teardown group, with collapsed time-ordered nodes and visible failures.
- Describe LAN binding through credential-store activation instead of the retired checkout auth file.
- Use one compact worker checklist in pipeline, step inspection and slot views.
- Show who an active run is waiting on using the shared lifecycle activity label.
- Move sign-out into the account menu with confirmation; retain sign-in for 30 days and reconnect through gateway restarts.
- Share QA profile selection across Dispatch and PR requests, disable unresolved choices, and show the admitted profile id and title.
- Keep pending visual judgments visible while evidence loads or fails; wait up to 60 seconds for gate evidence.
- Review criteria, source-bound Before/After captures and fullscreen video moments together in the Evidence tab, with Unassigned media kept separate.
- Show visual-review delegation and reviewer identity beside acceptance verdicts.
- Add the shared Sign out / switch account control to forget this device login and disconnect until explicit login or pairing.
- Require stored or explicitly supplied login credentials instead of build-time environment secrets, including in the sample configuration.
- Show authenticated visual claim reviews through the shared evidence model.
- Use the shared run evidence contract in package status and recovery guidance.
- Review and record verified untestable exceptions without resolving the evidence gate.
- Add reasoned evidence-policy attestation to the existing publish gate with confirmation and package binding.
- Show shared source status and scoped pin controls in farm, node and run views, with dispatch selections and persistent operation diagnostics.
- Show compact evidence package status and collapsed diagnostics, with neutral legacy evidence and read-only retained reports.
- Display readable run titles in lists, retrospectives, detail and decisions with two-line cards and full title on hover.
- Show retained retrospective reports and specific usage/code-delta capture reasons.
- Use the shared evidence review model for claim/step navigation, verified video markers and bounded playback (ADR-062).
- Show review rounds as N/5 and disable another review when the budget is spent.
- Move delivered roadmap work into a collapsed group with PR links and prominent delivery status.
- Make inventory selection visible and close details when the selected row is activated again.
- Invalidate review posting confirmation when the reviewed content changes.
- Show selected-flow recipe requirements, registration and scoped live verification in Dispatch, including the checked revision and target; clear results when the selection or gateway changes.
- Show gateway prerequisite reasons and distinguish fixing, reviewer failure and reconciliation in run views.
- Use the protocol timeline-binding validator when opening recipe video evidence (ADR-062).
- Show retained check metadata in CI decisions without changing timeout auto-resume.
- Show local CI commands, exit codes and execution logs in the publication package.
- Review and dispatch choices share runner, model, effort and WARM/COLD controls across gates, dispatch, backlog and PR workflows.
- Share decision candidate selection and improvement Apply routing and validation results with Companion.

- Portable workspace pool policies render as the configured pool and retain their runner/model defaults; machine selection narrows that pool without requiring a literal machine list in the pack.
- PR previews load explicit task-artifact screenshot links even from older packages with incomplete inventories, and repeated references to one image stay resolvable.
- Show runner/model/effort as visible shared chips across dispatch, review, backlog launch plans and Eval candidates, with execution options always open.

## 0.20.7 - 2026-10-10

- Clamp action marker labels and seeks to measured video frames when their clock windows overlap partial footage. Use the loaded media duration if native timing retains a longer tail, and keep markers outside playback disabled as unrecorded.

## 0.20.6 - 2026-10-10

- The Ready gate PR preview shows the title and body that will be published (`currentDescription`, re-rendered when the gate opens and at approval) instead of the reviewed package's, and the completed card shows the body that was posted.
- The acceptance panel shows a muted "evidence manifest unreadable" line when the manifest behind the evidence fallback cannot be read, apart from the ledger error.
- Archive (run detail and bulk) waits up to 5 minutes, like slot actions, since archiving a blocked run can release its slot. Bulk archive no longer stops at the first refused or slow run: it archives the rest, keeps the failed runs selected and lists them with their reasons.

## 0.20.5 - 2026-10-09

- Acceptance criteria evidence on the run page opens in the run's evidence lightbox instead of a new browser window: prev/next steps through that criterion's files, the caption names the criterion, and non-image files use the lightbox's artifact viewer. Cmd/middle-click still opens a new tab. The URL names the criterion (`artifactAc`), so a reload or shared link reopens the same set at the same file, on a finished run too. Every media lightbox (run evidence, gates, family observability) now resets its kind filter when it opens or when the page selects a file the filter hides, so the file you clicked shows.
- The run-detail ACCEPTANCE CRITERIA panel shows "evidence linked" (muted, dotted, with the linked files) for criteria the evidence manifest covers when the run wrote no acceptance ledger, labels the panel "from evidence manifest, not verdicts", and keeps the assessed count at what the ledger recorded. Every other criterion stays NOT ASSESSED.
- The dispatch wizard sends Skip Prepare with its slot candidates and reloads them when the toggle changes, so a slot whose repo cannot prepare (a single-branch clone) is selectable for a dispatch that keeps the checkout. Under Skip Prepare the slot list, run creation and the queue all drop the prepare profile, so a profile's device requirement no longer disables a slot the dispatch would accept; changing the Prepare control reloads the slot list once.
- The pre-publication cockpit Diff tab has the same "Hide tests" toggle as the workspace diff views and shares their remembered preference. File pills and the tab count follow it ("Diff (5 of 12)"), and a hidden selected test file hands the viewer to the first visible file.
- Every diff and changed-file view now has the "Hide tests" toggle through one shared filter: the review-pr run page file tabs ("8 of 17 files"), the native session Changes list, improvement proposal diffs and diff artifacts opened in the lightbox join the gate Diff tab, slot changed-file lists and the diff viewer. The slot branch diff list uses the project's test globs like the rest.
- One-file diffs outside those lists (the slot editor diff tab, the desktop slot workspace diff tab, a native session Files-mode diff) show the toggle on a test file and hide its diff behind a placeholder. Hiding tests on a review where only tests changed now clears the open file instead of leaving its diff on screen.

## 0.20.4 - 2026-10-08

- A pipeline node whose step waited shows queue and execution time (`q 2m 10s · 5m 12s`), and the step inspector shows Queued, Executing and Last progress rows.

## 0.20.3 - 2026-10-07

- The work-graph panel labels a `published` edge "upstream PR published", and the roadmap graph composer offers `published` as an edge condition.

## 0.20.2 - 2026-10-06

- Runs that can still move show, in the Runs list, when they last made progress (a status change, a step, a decision, the run start, CI-watch progress or structured runner activity) and one line on what they are doing: the pending decision with its primary action, a finished worker, a pause or an uncertain delivery waiting on the operator, the running step, or "Stale" after an hour with no progress and nothing pending.

## 0.20.1 - 2026-10-05

- Label worker command activity as "Last worker command" with "Command running/completed/failed" badges, so a failed `harness run` no longer reads as the run failing; while the run is still working and a checklist step is open, a failed command is shown in amber with "run still in progress". The panel keeps the latest command and its parents instead of flipping to an older failed one when a heartbeat is late. "View operation log" now opens the log (from the monitor step on a finished run), step files reopen from their link, and a link that cannot open says why.

## 0.20.0 - 2026-10-02

- Show executable recovery hints for blocked runs and allow steering a busy native worker through a persisted message queue.
- Default additional reviews to a warm static recheck and show requested, starting, and running review progress.
- Default new Codex selections to GPT-6.1 Sol while preserving saved model choices.
- Show closed historical worker terminals without a recovery loop, with saved run details and an explicit action to open the current slot terminal.
- Improve worker progress readability with higher-contrast checklist text and shared, visible operation-log links across run and slot views.
- Replace unsafe static-review setup retries with a link to request another review of the same PR.

## 0.19.0 - 2026-09-29

- Show command stages and output freshness beside worker progress, with refreshable and followable operation logs.
- Restore selectable runner catalogs and per-user visible models and default-model settings in Dispatch and related pickers; default Cursor to Claude Opus 5.5 high while preserving existing choices.

## 0.18.0 - 2026-09-28

- Display retained HTML reports with inline recordings and proof links in an isolated viewer; navigate measured video frames and action markers, and close execution without changing validation results.
- Explain when an older desktop shell cannot copy a supported view link.
- Show run results, reports and browsable files in run details and family view before worker recovery; distinguish output review from comparison runs and publication.

## 0.17.0 - 2026-09-27

- Default Codex pickers to GPT-6 Sol, offer GPT-6 Luna, and retain saved GPT-5.4/5.5 selections without offering them for new choices.
- Allow simulator boot and its Metro dependency to finish before resource panels time out.
- Dispatch, dispatch-config and ready-gate review rounds are static only, and Dispatch names the farm QA preset used for separate runtime validation. Backlog and Work Graph editors label a stored legacy full-live round and convert it to static only when the operator asks.
- Add explicit checklist, validation-depth and Co-Pilot context suggestions from PR and run views, with packet preview and assessment history.
- Show provider/model usage, cost and latency beside assessment history so opt-in recommendations can be compared without implying measured workflow savings.
- Let operators associate saved failure advice with a specific pending decision and inspect associated chosen actions in assessment history.
- Show saved acceptance-evidence verdicts and their admitted text in assessment history, with a dedicated filter.
- Show advice at every eligible run gate. Filter advice history and show the saved decision, options, provider, model, operator rating and chosen run action.
- Offer the existing decision advice panel for any eligible pending run decision, regardless of its type.
- Explain when a chosen slot cannot use a suggested Companion profile, and hide its apply action until the operator changes slots; auto-picked slots can still search for a compatible slot.
- Allow assessment feedback for plain model judgments that do not report probability distributions.
- Offer a read-only recommendation panel for eligible pending run decisions when explicitly requested.
- Count assessed acceptance criteria separately from proven ones, and show unresolved cleanup with the last provider check instead of implying a fresh health result.
- Show blocked workers how to restart on an available worker after slot release, or resume monitoring after a fresh signal and proof-resource check while they still own the slot. Update-branch runs without worker selection instead direct operators to start a new run.
- Offer GPT-6 Sol in the Codex model picker and use Cursor's advertised Grok 4.7 model IDs.
- Add experimental, opt-in advice for recorded development failures with approved text, durable request limits, explicit retries and shared assessment history.
- Keep PR-rule previews deterministic, show loading feedback and report match counts explicitly.
- Show assessment history, answers, uncertainty and operator feedback under Intelligence, with PR preview links and full-history or selected-case report export.
- Explain unavailable review terminals when dispatch never started or the worktree was cleaned up.
- Offer Grok 4.7 model choices for Grok and Cursor.
- Display and refresh provider/account entries for each runner in Config and Fleet, including Pi and OpenCode, with host-targeted status commands to copy for manual inspection.
- Offer current Anthropic Opus, Sonnet, Haiku and Fable models in the Pi runner picker.
- Expand and scroll long step commands and output so preparation failures remain inspectable.
- Offer the dangerous publication override for missing, failed, or stale reviews, without waiting for review retries to run out. A fresh direct run fetch also restores gate actions when the bulk run list times out.
- Add a native-app Copy link button beside the connection status, preserving screens, filters and selected files in credential-free app links.
- Update a clean gateway checkout from the update banner with progress, errors and rebuild guidance; refresh stale status after local pulls.
- Keep navigation on the requested run or slot when background work from a previous slot finishes, including desktop deep links.
- Restore diff and source editor styles inside review gates in packaged desktop and production web builds, where bundled CSS filenames no longer identify their libraries.

## 0.16.0 - 2026-09-20

- Use Command Center on macOS with Remember me, encrypted credentials and menu-bar attention, alongside the existing web client.
- Static review workspaces receive live checklist, child-unit and acceptance updates; progress is matched to its owning run consistently across desktop and Companion.

## 0.15.0 - 2026-09-20

- Run detail shows an acceptance-criteria panel (ADR-060): a row per criterion with its verdict, proof mode, evidence links (through the run-artifact endpoint) and note, counted as `proven/total` against the criteria the task registered. A criterion the worker has not judged yet reads `no verdict` rather than being hidden, and the panel opens while any criterion is unproven.
- The acceptance panel shows `ledger unreadable: <reason>` when the gateway could not read the ledger or the criteria list, instead of rendering nothing.
- Task-progress updates from a child checklist unit are accepted while their parent checklist is the active one, through the shared protocol rule (ADR-060). No child rendering yet.
- Diff file lists (slot view changed files, slot workspace committed changes, and the diff modal used by the review and ready workspaces) show the code/test split and a **Hide tests** toggle that flips every open list together (in the slot view it covers the staged, unstaged and untracked rows as well as the committed group, all with the project's patterns) and is remembered across reloads, so a quick PR review can focus on app code. The open file stays listed while hidden. Test files come from built-in patterns plus the project's `diff_view` overrides; the modal uses the same patterns as the changed-files list.
- Run detail offers **Archive as blocked** on a blocked run with nothing left to advance (worker signaled blocked, uncertain prompt delivery). It keeps the outcome in history and leaves the active list; step replay stays the retry path. Bulk archive in the run list accepts the same runs.
- Extra-review checklist progress stays visible on human-gate and package-refresh while the reviewer is working. Waiting on extra-review findings says so instead of "Worker finished", and the pipeline marks the publish-gate as now. Opening a step inspector no longer duplicates the live checklist under the canvas; the inspector keeps the boxes when live progress has not bound yet.
- A checklist step that owns a child unit shows it nested under the step: source, status (running, blocked, stale, complete), its own step count, current step, and its steps on expand. Progress tracker, run-detail pipeline panel and step inspector all render it, the parent's own counts are unchanged, and expanding or collapsing a unit sticks while progress keeps updating but starts fresh when the view moves to another run (the last three runs are remembered).
- Checklist timing in the gate summary (retrospective and publication gate) lists each child unit's own steps under the step it hangs off, titled by its source; a child whose parent step never got ticked still gets a row.

## 0.14.0 - 2026-09-18

- Ready-gate copy names a review that stopped at its fix-attempt cap, with Independent Review as the unblock and Bypass Review (dangerous) as the override. Run-list gate labels include review-blocked and retries-exhausted.
- Independent-review sequence rows expose model and effort (thinking) again, not only runner.

## 0.13.0 - 2026-09-17

- The execution-template picker no longer filters or shows a template run mode; the run's mode still selects the project default and the remembered per-mode choice.
- Dispatch and comparison pickers include the `pi` runner, defaulting to `grok-4.6`, with PI `--thinking` levels for every PI model (default `medium`) and a hint for Ollama/LiteLLM/router model ids.
- Runner-session reopen and tmux attach controls copy a command for the named node instead of looking like they execute, keep the command visible if the clipboard is refused, and Open on host recovers a dead session then attaches the terminal to that pane.
- Show PR feedback candidates (author kind, reviewed commit, revision, attribution, consumption state) on the retrospective rail and inbox card, and show the canonical library destination plus the "Recorded in canonical library" gate on learnings-draft cards.
- Render farm-defined QA input fields across Dispatch, PR requests and automation; select QA domains in Dispatch.
- Offer re-review of the latest PR changes from saved worktree review results.
- Share workspace pins across run, terminal and slot views. Show worktrees alongside active terminals, provide searchable session cards with explicit session-ending controls, and expose review progress and checklists in an optional process panel.
- Reuse terminal, conversation and checklist views for slot-free reviews, with Terminal or native execution. Hold reviews at the publish gate by default; keep the shared diff, comments and artifact viewer available in run history.
- Keep manual Review runner and model choices consistent with other flows, including custom models; farm defaults remain overridable.
- Use selectable review machines and a shared default QA profile picker; keep execution overrides and QA input JSON under expandable options.
- Separate static Review from farm-configured QA profiles in PR requests and policies. Choose publication inheritance or overrides, and inspect or retry publication from run detail.
- Launch static PR reviews on configured machines, inherit farm defaults, and keep on-device review on runtime slots.
- A review run finished or blocked with "Review is stale" shows **Re-review on latest head**; it follows the chained run when the reviewer session was handed the follow-up, or opens the queued round in Need Review.
- The PRs page opens on a "Mine" scope (PRs by your GitHub logins plus farmslot-run PRs, editable per browser from the ⚙ next to the pill, prefilled from the gateway's configured GitHub accounts); "Mine" counts PRs a run created, not PRs a run only worked on, and any PR you explicitly take over ("under my guard") from its detail pane; "All PRs" and "Monitored" remain. Clicking a card selects it and updates the URL. Reason chips name who requested changes, say "Fix pushed, awaiting re-review" once the author pushed after that verdict, and list who GitHub is still waiting on. "Need Review" groups PRs by what you must do next: re-review because the author pushed since your changes-requested, not reviewed yet, waiting on the author, reviewed by you, not ready.
- The PRs page shows a loading placeholder while pull requests are fetched from GitHub and a pulsing "Fetching PR info…" note during background refreshes; merged and closed PRs are hidden behind the "Show merged / closed & history" toggle with a hidden count in the header; each card and list row carries a reason chip (merge conflict, failing checks by name, bot comments, changes requested by a reviewer, waiting for review, checks running) with the full list under "Why it needs you"; board cards name the PR author, board columns share the available width and empty columns collapse to their header; the Reviews tab is now "Need Review". The list arrives from the gateway's warm copy, so reloads and reconnects no longer wait on GitHub; the "ago" stamp reflects the GitHub fetch time and "Fetching PR info…" also shows while the gateway refreshes in the background.
- Explain dispatch settings in a collapsible guide and field hints; match the worker-interface choice to existing buttons and reset unsupported Conversation selections to Terminal.
- The run page keeps its direct `run.get` copy when the shared list row has trimmed decision payloads and renders the gate, review and recipe panels from it, refetching when the row moves on; gate approvals and step replays are no longer paused behind "Run refresh failed" on large fleets.
- Select the local load balancer for gateway intelligence using its configured environment key, without an upstream sign-in flow.
- Manage optional native configuration profiles, check their login status and retain the selected configuration when resuming a conversation.
- Give enrolled native-only accounts a conversation workspace without farm navigation or background farm requests; clear prior account views on reconnect or credential changes.
- Dispatch or queue native workers and use a task-bound conversation with tools, files and diffs. Open previous worker attempts from Run Detail and keep their history separate from the successor’s messages and controls. Resume stopped workers from decisions while preserving conversation and task progress, and keep controls reachable on long run pages.

## 0.12.0 - 2026-09-13

- Slot view shows the harness readiness record from the last prepare: verdict, harness name and version, and one dot per readiness step (pass, fail, skipped).

## 0.11.0 - 2026-09-13

- Flow graph monitor tooltip names `CHECKLIST.md` as the file whose checkboxes drive worker progress.
- Operate native sessions on connected execution nodes, keeping session controls, delivery receipts, and workspace views bound to the selected machine.
- Add an opt-in agent workspace to Copilot with runner/model selection, resumable conversations, tool activity, approvals/questions, and embedded source and changes views.
- Make runner-session reopen and tmux-attach copy controls more visible on run detail, and show them on the family selected-run so any family member can copy the same commands.
- On the experimental History tab, show a recycle snapshot of the runner transcript when the live session file is gone. This is a rare review path, not a new panel.
- On family run history, reopen the publish-gate workspace for a selected run that had one, including done and cancelled runs. Maximize it for review. The link keeps `gate=1` or `gate=max` so a screenshot can return to the same panel.
- On a timed-out interactive handoff, offer Extend monitoring for another timeout period without SIGNAL.json. A blocked run with a live monitor keeps the existing worker checklist panel.
- Show GitHub review requirements separately from run setup, suppress duplicate review starts by default with an explicit Review anyway override, group the review queue by status, and toggle PR details by clicking the selected row.
- Show the PR author in the PR list and selected detail header.
- Unify tracked PRs, monitoring, and review candidates around one full-width list with a closable right-side detail overlay, URL-restored sections and mobile navigation; separate automation settings and distinguish teams from rules.
- Show ongoing PR work and its slot on monitor cards, with check and repair controls disabled until the active run ends.
- Make monitored PRs compact and expandable, improve text contrast and PR boundaries, show check schedules, and explain alert and agent-repair actions.
- Configure how often rule-created monitors check each PR, separately from matching-PR discovery.
- Reuse searchable shared choices and slot dialogs across PR configuration, and restore team/rule drafts and editor navigation from private browser draft links.
- Simplify PR team setup with existing farm selection, Project URLs, configured gateway accounts, and collapsed advanced settings; explain teams versus rules, keep forms within mobile widths, and pause dashboard polling while editing.
- Add persistent PR monitoring, direct review/QA intake and project publication policies, with team/rule editing, Project/view filter mapping and notification acknowledgement, inherited slot/model and saved-reviewer controls, and visible queue/provider status.
- Keep browser recipes on the configured Command Center origin and activate that tab before sending input.
- Hide the CI polling countdown and check-now button while an operator decision is pending.
- Default Codex to GPT-6 Astra with high effort and support all six effort levels, including max and ultra.

## 0.10.0 - 2026-09-08

- feat(posture): Run Detail says when a gate-parked run is being restored into a different slot than it was parked from, names both slots, and tells the operator to attach to the new one. The line is absent for an ordinary same-slot restore, and the restore target and its original are exposed as data attributes for CDP proof.
- feat(runtime): the Slot View capability panel says which scoped claim a queued reservation is behind, its place in the fleet-wide queue, and the run holding the claim — which is usually on another slot, so nothing else on the row could point an operator at it. Run Detail's posture panel shows the same wait for the run itself. Position comes from the Gateway's derived queue, never counted from the slot-filtered lease list, which would tell every waiter it was first.
- feat(posture): the Run Detail posture rows show the device each capability lease actually resolved to, and the recipe replay controls take a target device, so a replay can run on another simulator or serial without re-dispatching the run. The identity is picked from the machine's own device list, which the controls read from the Gateway and refresh while they are on screen: each choice shows the device's state and every slot that configures it, so a device two slots share names both. A machine that lists nothing for the chosen key, or whose device list cannot be read, falls back to the free-text field and says which of the two it is; `Other…` reaches that field on any machine. An identity the machine does not list also keeps the free-text field, so the control can never display one device while Replay sends another. A typed identity is still validated client-side against the protocol's identity charset. Leaving the choice empty replays on the slot's configured device. The `platform` selector is offered alongside the identity, so a target can also say which of an iOS and an Android provider it means; a platform with no device is refused in the client, as the Gateway refuses it.
- feat(posture): the machine pause dialog marks a manifest resource the project catalog retains as "kept running", so an operator previewing a park is not told something will stop that will not. A parked release record no longer flags a retained resource that is still running as an unexpected residual, while a retained resource that actually stopped is still a warning.
- chore(dev): machine pause dev fixtures carry the new `slotDisposition` field on preview runs, and the restore preview fixtures carry the `restoreTarget` the Gateway now serves — the slot a park would be restored into and whether it can take the run back.
- feat(posture): Run Detail shows the ADR-054 resource posture beside the pipeline — the effective posture, its policy source, retained/warm/stopped/failed counts, the last transition, and one row per capability giving the Gateway's desired disposition against the observed provider state.
- feat(posture): a run parked with `free-slot` says so wherever it is shown. Run Detail's posture panel names the parked state, the slot handed back to dispatch, the preserved branch and tip, and the slot a restore would use; the gate says that answering restores the run into that slot first, or shows the typed refusal (`RESTORE_SLOT_TAKEN` and friends) standing against it; and the run's Slot badge marks a freed slot as freed for dispatch instead of implying the run is sitting in it. The park notice renders even though a parked run hides the posture choices, which is exactly when the operator needs it. The machine pause dialog's restore rows carry the same summary with the Gateway's live availability verdict. Availability is stated only where the Gateway answered it; elsewhere it reads as not read. The freed slot is described as released by this run rather than free now, because a successor takes it routinely and the old wording sat on screen beside `RESTORE_SLOT_TAKEN`. A park that failed partway says which of the two it is — answerable where it stands, or owing a restore that waiting will not produce — and the Slot badge drops its restore promise once the run is terminal.
- feat(posture): human gates offer the four operator choices with the Gateway's effect preview, and carry the choice through as the typed `resourcePosture` param. Choices appear only where the Gateway would honour them, a refusal such as park-ineligible is shown instead of resolving the gate, and a choice that cannot be sent says so rather than disappearing.
- feat(posture): after a gate resolves, the persistent posture summary reports that resolution's outcome, or that the Gateway is still reconciling it.
- feat(posture): Slot View separates lease state from provider state and offers acquire, restart, and stop recovery actions built from the capability's recorded proof requirement. Restart confirms the release before reacquiring, a warm provider is stopped through `runtime.capability.stopWarm`, and a failed action stays on screen.
- feat(dispatch): backlog dispatch settings expose `waitPolicy`.
- feat(posture): every posture surface reports what the Gateway observed, never what was intended: a released lease inside its keep-warm window reads as running, a provider is counted stopped only when a stop was observed, and a result the Gateway did not attribute to the operator's choice is described as the run's posture rather than as their outcome. The counts, the desired-versus-observed comparison, and the post-resolution correlation all come from the shared protocol contract.
- feat(runs): Run Detail lists each agent context's runner session with its runner, model, short session id, structured liveness, addressed by exact context so two same-role reviewers stay distinct, and copy buttons for the gateway-built reopen and tmux attach commands.
- feat(dispatch): add Cursor `gpt-5.6-sol-max` and drop unused Grok 4.5 model chips.
- fix(runs): adopt a refreshed publication decision before re-enabling approval, preventing a fast post-refresh click from submitting the previous package identity.
- fix(dispatch): count the first configured independent publication review toward the required minimum, and reject queuing a replacement against changing slot state.
- feat(dispatch): show unowned ready runner sessions as selectable `WARM · REPLACE` slots; selecting one sends an explicit fresh-replacement intent instead of treating the slot as disabled.
- feat(notifications): add configurable operator-attention alerts with focused-tab sound and optional background desktop notifications for new decisions and monitor violations; apply tag deduplication before sound and banner delivery.
- fix(runs): show completed interactive workers as awaiting operator action, render monitor as finished, and hide the Resume control that immediately re-paused on the terminal signal.
- fix(runs): keep publish-package and artifact-mirror refresh waiting while `file.transfer.progress` is still moving; idle-timeout only after a stall, not a 15s wall clock.
- fix(dispatch): load template catalogs and slot availability once, then filter locally when switching farm, flow, domain, or mode. The slot list has a Refresh control for a forced host recheck or a failed load.
- fix(runs): Complete Manually is available on failed runs and can prompt for an optional PR number. A failed slot release after the run is already `done` is shown in an alert. Replay is hidden on run detail, slot view, and family inspector once the hatch flag is set.

## 0.9.0 - 2026-08-21

- feat(resources): add a pressure dispatch-gate toggle to the resource view with confirm-to-disable, authenticated last-change provenance, and a visible warning while prevention is off (MANUAL-000109).
- feat(resources): pressure cards label restored-from-last-session history with explicit staleness instead of waiting for three live samples after a gateway restart (MANUAL-000109).
- feat(dispatch): the dispatch wizard shows backend pressure-rejected machines with attributed causes on their candidate rows, a decision panel with sustained sample evidence and refresh, and a deliberate one-dispatch override confirmation bound to the rendered generation; admitted previews forward their identity so stale evidence is rejected at execution (MANUAL-000109).

## 0.8.0 - 2026-08-20

- feat(resources): open machine-scoped pause, release, durable progress, and selective restore controls from each pressure card, with backend-owned eligibility and reconnect refetch.
- fix(resources): preserve reviewed restore selectors, scope pause and restore confirmations independently, interpret residuals by lifecycle phase, retain load and sampler diagnostics, and defer progress-event refetches until machine relief mutations finish.

## 0.7.0 - 2026-08-20

- perf(resources): make Resource view discovery cache-first instead of running `resource.health` for every slot, show bounded machine pressure trends plus read-only process attribution, and require a two-step cleanup impact review with explicit watch-pause guidance.
- fix(runners): select `grok-4.6` by default for the standalone Grok runner.
- fix(ci-watch): expose Check now in run summaries, share one bounded poke controller across run surfaces, and hide the polling countdown while a worker fix is active.
- fix(runs): color-code projects consistently with Companion and show the worker's parsed current checklist item in active mini pipelines.
- fix(copilot): make the shared tmux terminal the primary Co-Pilot surface, collapse runtime controls, remove the redundant message composer, and use the gateway-owned pane identity instead of filtered inventory discovery.
- fix(dispatch): cache execution-template variants so domain and mode filters switch immediately.
- fix(review): follow the authoritative active task across retained review/fix rounds, select the reviewer-authored recommendation after artifact refresh, show per-step timing for each round, and collapse directory mirrors to one clearable aggregate transfer.
- feat(copilot): configure and persist the shared runtime runner, model, and gateway autostart policy from the existing drawer.
- feat(slot-view): show planned/acquired runtime capabilities with cost, owner, health, provider provenance, release effects, and an operator release control.
- fix(runners): default Cursor Agent selections to `cursor-grok-4.6-high-fast` and expose the current 4.6 choices.
- fix(review): render review workspaces and the slot source tree from the frozen reviewed SHAs, so later base or PR movement cannot inflate or replace the operator's diff.
- feat(copilot): evolve the existing drawer with shared runtime lifecycle, runner/model/tier, tmux/checkout metadata, pressure visibility, explicit stop/reconnect, and bound dangerous-start confirmation.
- fix(runs): expose Cancel for recoverable blocked runs and Delete for terminal runs directly in run details, reusing the gateway lifecycle used by Manage Runs.
- fix(slot-view): decouple terminal window navigation, primary-worker TASK progress, and reviewer history selection; remove the resize redraw nudge that left duplicate tmux status rows.
- fix(slot-view): remove the redundant agent-context strip above the live terminal; tmux's native window controls remain the single navigation surface.
- fix(review): show reviewer transport failures as "did not run" with their delivery reason instead of presenting them as zero-finding reviews.
- fix(review): present review checks as ordered rounds with intervening worker fixes, let operators switch between chronological and reviewer-grouped history, distinguish stale or undelivered findings, and open nested review diffs above the history before restoring its prior view.

## 0.6.1 - 2026-08-11

- fix(pairing): let operators select the gateway profiles encoded in Companion pairing QR codes, invalidate stale QR codes when pairing inputs change, default to one LAN address instead of syncing every detected interface, choose existing principals from the gateway inventory, and revoke active device credentials from the same access panel.

## 0.6.0 - 2026-08-10

- fix(backlog): share backlog metadata and dispatch controls across create/edit, with explicit run mode and project-owned template selection; keep descriptive metadata editable after execution while locking dispatch ownership.
- fix(backlog): require an owner under multi-project creation scope and clear project-owned dispatch fields when that owner changes.
- fix(transfer): mini pipeline package-refresh segment uses the same purpose filter as the full renderer so finalize uploads and release-artifact mirrors are not misattributed (MANUAL-000095 self-review).
- fix(transfer): bind package-refresh vs finalize pipeline nodes to distinct transfer purposes so one run transfer cannot animate both (MANUAL-000095 self-review).
- fix(transfer): lazy-load gateway in the transfer store (Node renderer tests), resync banner/mini pipeline when runId/run changes, and never swallow listener exceptions (MANUAL-000095 self-review).
- fix(transfer): strict run-scoped pipeline filter (no unscoped bleed), pure model helpers for unit tests, and surface listener errors instead of empty catch (MANUAL-000095 self-review).
- feat(transfer): show live file-transfer progress on the pipeline package-refresh and publish nodes (and mini bar titles), plus a strip under the canvas while a transfer is running for that run (MANUAL-000095).
- feat(transfer): cancel control, multi-file counts, run-detail inline transfer panel (MANUAL-000095 follow-up).
- feat(transfer): determinate file-transfer progress banner (filename, bytes/percent, phase, failed) driven by `file.transfer.progress` events (MANUAL-000095).
- feat(decisions): render learnings-draft cards — domain antipattern drafts with target paths, teaching holds, and the inbox receipt status (MANUAL-000075).
- feat(dispatch): replace the execution-template pills with a reusable filterable catalog picker — Domain/Run-mode filters with visible result counts, per-row source/domain/platform/digest provenance, filter-named empty states, and loud domain-restricted/unavailable source notices (MANUAL-000076).
- style(runs): reformat run-detail-model and review-gate-display test to satisfy the repo Prettier gate (no behavior change).
- fix(runs): allow a blocked run that still holds a slot and has no unresolved operator decisions to replay its pipeline after review recovery, and show the pending worker-fix/re-review phases for exhausted review loops whose findings were never delivered.
- feat(pairing): choose scoped existing-principal or new service-principal authority when creating a pairing code.
- fix(pairing): encode one shared pairing code across every advertised gateway address instead of minting address-specific credentials.
- fix(auth): preserve password-mode transport compatibility with Basic auth on fetch requests and an explicit password query only for headerless resources, without treating passwords as bearer tokens.
- fix(review): default new review requests to a fresh session and report trusted passing, unresolved, and stale-ignored counts in the review-flow modal.
- feat(review): let operators continue same-run reviewer context or start fresh when requesting each independent review, and make package refresh plus the review/rework path explicit in the pre-publication cockpit.
- fix(review): visualize each findings → worker fix → re-review sequence in the shared ready-gate timeline and stop presenting zero-change handoffs as worker fixes.
- feat(review): default PR reviews to static validation and render the prior-review generation, reviewed head, findings, and evidence before continuation.
- feat(review): render the shared cross-generation review chain and reviewer-session continuity in run details.
- fix(runs): show publication review recovery status and its operator-required error in the existing run pipeline details.
- fix(terminal): bind and unbind the terminal's capture-phase image-paste listener on connect/disconnect rather than on first render and terminal disposal, so image paste survives a DOM move or an xterm re-initialization; the non-image Cmd+V path sends through the same unguarded sender as every other intercepted key combo again.
- fix(terminal): pin each image attachment to the terminal target it was added on, hide attachments on worker terminals where the protocol cannot serve them, consume unsupported file drops instead of letting the browser navigate away, and cap the attachment tray height.
- feat(terminal): paste (Ctrl+V/Cmd+V) or drag-and-drop an image onto a slot terminal to attach it to the running worker, with a card showing thumbnail, filename, size, determinate upload progress, distinct upload vs runner-delivery states, retry, and remove.

## 0.5.0 - 2026-08-06

- fix(slot-view): refresh committed-vs-base changes when `HEAD` changes without an ahead-count change, and share PR-base normalization across live, review, and ready workspaces
- fix(slot-view): resolve committed changes against the open PR's actual base while keeping staged, unstaged, and untracked files in their own source-control groups
- fix(dispatch): use one sortable slot-choice table across Dispatch, Backlog, Roadmap, and Work Graph, with shared lifecycle/worker colors and bounded scrolling for long fleets
- fix(runs): clear run-scoped worker progress immediately when the selected run changes and ignore late progress or family responses from the previous selection
- fix(runs): show the live current-package review summary in run details instead of retaining the gate-time snapshot after package or review changes
- feat(runs): selecting a Runs inventory row opens the existing full detail beside the list, preserving filters while operators inspect its pipeline and slot; run and publication descriptions now use readable foreground contrast, with an explicit link to the full run workspace
- fix(runs): label a retained publication-review launch refusal as **review launch paused** instead of implying that an independent reviewer is running
- fix(roadmap): run deletion/archive events invalidate delivery even when the affected run is outside the paginated client run list, preventing stale badges and lineage detail
- fix(roadmap): the delivery revision tracks backlog rows reachable only through `RoadmapItem.promotion`, which carry no `roadmapItemId`; filtering on the canonical link alone dropped a supported lineage case and left its badges stale
- fix(roadmap): the delete confirm snapshots its target instead of re-reading `_selected`, which falls back to the first row and can name one item in the prompt while deleting another. Defence in depth rather than a live bug — `window.confirm` blocks the JS thread — but it becomes a real swap if the prompt ever becomes async, and `_editHash` moves with the selection so the hash guard would not catch it
- fix(runs): the run pipeline's cancel button and the dispatch wizard's conflicting-run cancel report a partially applied cancel instead of ignoring the result — the wizard would otherwise clear the conflict and dispatch into a slot that may still be claimed
- fix(roadmap): full refreshes and delivery-only reloads use independent generations, so a run update can no longer discard an in-flight filter/search change; the delivery revision now ignores runs with no backlog link and backlog items with no roadmap link, ending continuous full-store reloads during unrelated run activity
- fix(roadmap): an explicit refresh drops its own result (and its error) when a newer refresh has claimed the panel, completing the stale-response guard across every read that writes shared roadmap state
- feat(slot-view): IDE-style per-file state chips (C committed / S staged / M unstaged / U untracked) in the unified diff list and changes activity, with one shared git-status palette across the source panel, changes activity, and file tree (untracked is now green everywhere, VSCode-style, instead of gray in the source panel)
- fix(roadmap): the delivery revision folds the fields the projection derives from (run status/PR number, backlog status/roadmap link/shipped ref), so two transitions inside the same millisecond still trigger a refresh instead of leaving badges stale
- fix(roadmap): a superseded delivery reload's failure no longer overwrites the error banner after a newer refresh already succeeded
- fix(roadmap): delivery _detail_ requests are generation-stamped too, so two overlapping `roadmap.get` calls for the same selected item cannot land out of order and restore stale lineage, and a superseded request's error no longer surfaces after the selection moved on
- feat(slot-view): the source-control panel shows every change vs the base branch — committed or not — as one deduped list ("All changes vs main"), with per-file diffs computed against the working tree
- fix(slot-view): branch-diff file list self-heals — the git-status poll reloads it after a transient failure or when the commit count changes, and failures render as "Branch diff unavailable" instead of a false "No changes"
- fix(roadmap): delivery reloads triggered by run updates are coalesced and generation-stamped, so a burst of `RUN_UPDATED` events cannot stack overlapping full projections or let a slow earlier response overwrite newer badges
- fix(roadmap): the delivery revision folds every row's identity, not just the count and newest timestamp, so swapping one linked row for another (or two edits in the same millisecond) no longer leaves badges stale
- fix(roadmap): delivery refresh tracks content, not row counts, so a run reaching `done` updates both list badges and the open item; unreachable evidence (archived-only families, URL-less PRs, deleted backlog items) renders as an inert chip instead of disappearing or linking nowhere
- fix(roadmap): delivery badges refresh when runs or backlog items change while the panel is mounted; backlog backlinks pin the item's status so delivered lineage is not filtered out; archived-only run families render without a dead link
- fix(progress): markdown-fallback step parsing uses the shared protocol enumerator, so informational checkboxes (ACs, pre-merge sections) no longer inflate step counts
- feat(roadmap): roadmap list and detail render the gateway delivery badge plus clickable backlog, run-family, and PR backlinks from the shared projection. The panel no longer joins the loaded run page, so historical runs stay visible
- feat(backlog): **Refine with runner** picker on backlog detail with launch/resume (Continue existing) parity to roadmap refinement
- feat(inventory): extract a domain-neutral shared work-inventory table shell and migrate Backlog, Roadmap, Work Graph, and Runs onto it with shared sort/selection/ARIA/overflow tokens (MANUAL-000074)
- fix(runs): keep the synthetic package-refresh node **pending** (not failed/red) while a post-gate re-review or worker fix is still in flight, even if an earlier review loop ended in issues/failed
- fix(runs): mini-pipeline and canvas share one tone map so reworkable review `issues` and package-change publish failures render **orange** (another loop expected), while terminal failures stay **red**; open issues no longer paint as done/green on the canvas
- fix(review): let operators omit visual evidence when publishing an approval, while preserving the choice across artifact refreshes
- feat(inventory): render Roadmap, Backlog, and Runs as dense sortable work tables with explicit project/state/activity columns, URL-persisted sorting, responsive selection detail, and no empty selection gutter
- feat(backlog): use a sortable work table as the primary scan surface while retaining the selected row's full right-hand detail panel; show status counts, flow/project columns, and exact-ref out-of-band activity. Run inference is activity-only, while detail/history remains anchored to durable linkage
- fix(runs): show active independent review/fix work ahead of the enclosing human gate in compact pipelines; reserve `publish ready` for gates that actually expose approval
- fix(runners): offer only the current `grok-4.5` model for Grok instead of stale model ids that the CLI silently replaces
- feat(runners): model pickers are scoped per runner (no fleet-wide bleed); Codex lists GPT-5.6 Sol/Terra/Luna (default Sol) with legacy 5.5/5.4; Cursor offers real `cursor-grok-4.5-high-fast` / `high` (drops invalid `grok-4.5-fast-xhigh`); default effort for Codex/Grok is `xhigh` when omitted
- fix(fleet): the Setup modal fetches seats for ITS machine only — the all-machines snapshot probes remote nodes and blew the 15s request budget, which is exactly the timeout the modal surfaced. Snapshots live in one client store shared by the fleet map and the machine config page (open either surface, the other renders instantly; concurrent fetches collapse), kept on failure, with a "querying node…" loading state, snapshot-age display, and Refresh buttons that force a live probe with a 45s budget. The config page gains the same runner-seats section (email, remaining quota — rounded, cooling) on pool selection
- fix(fleet): the machine Setup button renders even when the provider-accounts snapshot is empty or failed — hiding it made a merged feature invisible with no trace. The modal now explains an empty seats list (usual cause: node service not connected), shows the last fetch error, offers Retry, and refetches on every open so a node that reconnected after the last fetch shows fresh seats
- fix(roadmap): stop multi-project filters from silently pre-filling every capture target. Unscoped global captures stay visible, and explicit targets survive filter changes
- feat(ui): fleet machine headers gain a quiet **Setup** control that opens a Node setup modal with per-runner seats (identity/quota, bind/ambient) from `providerAccounts.snapshot` — no header chip dump; run detail shows the funding provider account label when present
- fix(roadmap): the delivery lineage panel shows an explicit loading placeholder instead of rendering nothing, so a slow projection read no longer looks identical to "nothing shipped"
- refactor: unified independent-review language (MANUAL-000008) — review timeline, gate summary, ready-workspace modal/shell, dispatch wizard and dispatch-config surfaces label every automated pass **Independent review** (operator-requested passes as _Independent review (requested)_); runner diversity renders as policy metadata (`runner: <id>` / `runner diversity`) via the new `reviewPolicyLabel` helper instead of the retired _External review_ / _Extra review_ kinds. Persisted decision-action ids are unchanged
- fix: PR cards render path-skipped CI checks with the `statusUnknown` dot instead of the pending color, and CI-timeout recovery / auto-resolve no longer require `passed === total` — skipped checks count toward the total but do not block a green verdict. Persisted ci-watch summaries carry the `skipped` count through snapshot reload
- fix: filter nested-loop task progress by active checklist basename so self-review panels do not accept stale events during fix or CI-fix phases; clear progress when `activeTaskFile` changes and label fix vs review progress from the protocol checklist registry

## 0.4.0 - 2026-07-27

- fix(ui): dispatching a backlog item whose graph node already succeeded now says no run was started and how to reset it, instead of reporting `Checked: succeeded` — which read as a confirmation while nothing had been queued
- feat(ui): status badges follow an attention order — failure, then work in flight (`running`/`dispatching`/`queued`, amber with a pulse, matching the fleet map's busy colour), then work merely available. `ready` was previously the only coloured status, so an idle item was the loudest badge on the board while a running one fell through to muted grey. Shared by the backlog and roadmap lists via one `statusTone` helper
- feat(ui): the roadmap screen lists items as single-line rows (stage, item id, title, backlog links, edit) instead of stacked cards, and the capture form is behind a `New item` button rather than permanently occupying the top of the page. Titles wrap instead of truncating. Project, target projects, tags and file path continue to show in the detail pane
- fix(ui): show the backlog/roadmap item ref (`MANUAL-000055`, a Jira key, a PR ref) next to the title in the backlog list and detail, work-graph nodes, the execution overlay and the roadmap composer. Every surface previously rendered the ref only as a fallback for a missing title, so it disappeared exactly when the item was well-formed — and work-graph nodes fell back to the opaque backlogItemId uuid rather than the ref the CLI and specs actually use
- feat: preview execution templates as an outline or exact source with provenance and optional selection guidance; keep selectors stable while catalogs refresh and remember domain, mode, and template choices per dispatch context
- feat: select compatible execution templates by project, flow, mode, platform, and domain in the dispatch wizard
- fix: show namespaced runtime evidence when inspecting nodes from a composed recipe dependency
- feat: dispatch wizard candidate rows that FIND_SLOT would reject (branch ownership, missing companion resources) render disabled with a NOT ELIGIBLE badge and reason tooltip, are excluded from auto-pick, and suppress nudge/fresh actions (`DispatchCandidate.ineligibleReason`)
- feat: the backlog panel status filter is a multi-select chip set (was single-select), defaulting to the live view — candidate/ready/queued/dispatching/running/failed/needs-attention visible, done/archived opt-in. The selection round-trips through the `backlogStatus` hash param (comma-separated, canonical order; default writes no param; legacy single-status links still parse)
- feat: flow selector, run filters, and flow-graph executor-lane labels render the renamed `update-branch` branch-maintenance flow (was `merge-main` / "Merge Main")

## 0.3.0 - 2026-07-13

- fix: slot lifecycle actions are unavailable for ghost slots missing from live pools (dev-harness gallery gained a ghost card)
- feat: add a Slot View reviewer tab that surfaces worker/reviewer context and mock review context data
- feat: add Slot View controls to reconcile runtime state and restore worker tmux sessions after gateway crashes
- feat: operator manual Dispatch enqueues a work-graph node even when its backlog item has autoDispatch off; the work-graph side panel now scrolls with its content

## 0.2.2 - 2026-07-09

- feat: backlog archive/delete/restore actions with a confirm guard; archived items are hidden from the default backlog list but stay reachable via the explicit `archived` status filter
- feat: add `grok-4.5-fast-xhigh` to the Cursor Agent model picker alongside default `composer-2.5`
- fix: lead the browser-blocked (https origin, insecure `ws://` gateway) disconnected message with the one-time `farmslot certs setup` + `farmslot up` fix that makes the gateway reachable over `wss://`, keeping the local-http-origin workaround as a secondary fallback
- fix: show Mark ready for failed and needs-attention backlog items so operators can clear stale run linkage without editing state files
- fix: reset failed graph-linked backlog items to `ready` when their run is deleted or missing, and retry graph enqueue when a prior completed scheduler ledger entry is stale
- fix: stop the gateway connection from spinning a doomed reconnect loop when the only candidate is an insecure `ws://` endpoint reached from an https origin (Chrome 150 blocks these as mixed content, including localhost); detect that state up front, tear down WebSocket listeners between retries so they no longer accumulate, and show a state-aware disconnected message that distinguishes a browser-blocked origin (open the Command Center from a local origin, or use a `wss://` gateway) from a gateway that is simply down (`farmslot up`, check `~/.farmslot/gateway.log`)

## 0.2.1 - 2026-07-03

- Warn and block Companion LAN QR generation when the gateway is loopback-only.
- Surface linked run summaries in roadmap, backlog, and work-graph detail views, and highlight pinned slots when their linked run is selected.
- Improve roadmap, backlog, and work-graph planning UX with shared dispatch configuration controls and spec review modals.
- Render interactive operator packets on run detail with artifact anchors and confirmed actions.
- Add an experimental Slot View worker History tab that renders runner-owned transcript turns with run, model, and session metadata.

## 0.2.0 - 2026-07-03

- Speed up slot-view terminal attach on deep links by mounting the terminal when `slotId` is known, debouncing target churn, and preferring fleet-bound runs over stale URL pins during hydration.
- Skip redundant `tmux.worker.list` polls while node inventory pushes are fresh and back off on list RPC errors.
- Hide alpha nav items (Intelligence, Evals, and other `maturity: 'alpha'` routes) from the menu and block direct hash navigation to them by default in production (shown by default on a dev launch); toggle via the new Config > Settings "Show alpha features" switch.
- Add ready-gate-style tab navigation to the review gate (Review, Evidence, Quality, Recipe, Learnings) with `?tab=` URL sync.
- Load release notes from generated JSON at build time so What's New works in Vite dev and production builds.
- Show What's New modal on the auth gate screen as well as the connected shell.
- Rename the team overlay concept to "domain" across the UI (labels, params, dispatch selection) to match the engine's domain abstraction.

## 0.1.1 - 2026-07-02

- Add a What's New modal driven by release-cut release-notes.json when the built app version is newer than the last seen version
