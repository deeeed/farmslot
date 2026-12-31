# Changelog

## Unreleased

## 0.2.6 - 2026-12-31

### New in this version

- Keep several gateways open at once, each in its own window with its own sign-in, storage and title. Switch or open them from the top bar, the Gateway menu or its shortcuts; a `farmslot://` link opens in the window used last and never changes its gateway.
- Open `farmslot://import?pack=<url>` links as a filled-in import form.
- Dictate into card answers, review and decision reasons, PR comments, drop notes and planning prompts. Press the microphone in the corner of the field.
- Start and stop dictation in the chat composer with `Cmd+Option+V`, choose and test the microphone in Settings → Chat composer, and watch a live waveform while you record.
- Queued messages show image thumbnails and file chips, each with a preview.
- The recording viewer marks every step on the scrubber and shows the running step as a subtitle. Screenshots are titled with their step's intent and outcome.
- The chat composer no longer shows the "An earlier generation has an unconfirmed outcome" notice after a resume.

### Needs an updated gateway

- Importing, updating and exporting project packs.
- Lead-driven interactive runs.
- Computer use on Macs. Each Mac also needs an updated node.
- Previews of files queued from another client. If the session runs on another machine, its node needs the update too.

## 0.2.5 - 2026-12-30

### New in this version

- Dictate in Farmslot Desktop, through the gateway or on this Mac. macOS asks for the microphone the first time you press Voice; the camera stays blocked.
- A dictated recording is kept until its text is in your message. If the gateway cannot be reached, play it, retry, transcribe it on this Mac or discard it, also after a reload.
- On-device dictation uses TinyASR, in English, after one 35 MB download. Choose On device or Gateway beside Voice or in Settings → Chat composer.
- Send any number of messages in a row. Each goes out in order, and one whose delivery is unconfirmed has its own Retry and Dismiss.
- Press Enter in a chat card's text field to send the card's main action.
- Evals lists every stored case once and groups live trials by case, with what changed on each relaunch. Launch can skip the LLM judge.
- Runs and Evals list every live run and no longer time out past 1,000 of them.
- Upcoming Work keeps its rows in place while items are retried, and remote terminals no longer flash.

### Needs an updated gateway

- Streaming and controlling devices that no slot uses, and booting an idle simulator.
- Upload progress, live text and correct repository, branch and slot names while you dictate through the gateway.
- Pausing eval groups, and adopting a published PR from the publish gate.

## 0.2.4 - 2026-12-29

### New in this version

- Packaged Farmslot Desktop builds show their real short commit SHA in the version label instead of `(dev)`.
- Rate-limited chats show a banner with `Resume at reset`, `Switch account` and `Dismiss`. Settings → Chat composer can resume them automatically; it is off by default.
- Settings → Subscriptions shows banked limit resets and their expiry, with a confirmed **Use reset** action for Codex accounts.
- Evals loads live trial counts and import marks in one read instead of one per dataset, and a listed dataset opens without a connection.
- The Devices page says a missing device tool "is not installed on this host" instead of showing the raw shell error.

### Needs an updated gateway

- Resuming chats, using a reset and the single Evals read need a gateway and nodes that include them. An older gateway still reads each Evals dataset on its own.
- Devices no longer lists a missing `simctl`, `adb` or `emulator` on a machine whose slots do not need it.
- Pull requests honor a recorded no-rerun decision and leave out older recipe captures.
- Frozen `wss://` connections are dropped as quickly as `ws://` ones, and workspace panels keep working when the system runs out of file watchers.

## 0.2.3 - 2026-12-29

### New in this version

- Farmslot updates itself: **Download and Install** downloads a new release, verifies its checksum, signature, Apple team and version, and installs it when you restart or quit. The previous version is restored if the installation fails.
- When Farmslot cannot replace its own app, it explains why and offers the release page.
- Version 0.2.2 and older cannot update themselves, so install 0.2.3 by hand.
- Evals compares up to three live trials of one case in the same workbench as archived trials. The scorecard covers outcome, efficiency, code footprint and configuration against a baseline you choose.
- Compared diffs are colored, with a file filter and a unified or split layout. Diff-of-diffs and the exported HTML report color added and removed lines too.
- The Evidence tab shows each trial's screenshots, videos, acceptance criteria and review findings side by side.
- Evals lists sort by date, `Newest first` or `Oldest first`, and the link keeps your choice.

### Already in 0.2.2, listed here for the first time

- Views, chats, slots and workspace files show loading skeletons over a slow gateway link. Views that were still loading used to be blank.

## 0.2.2 - 2026-12-28

### New in this version

- Slot View gives a chat docked left or right its own full-height column. Terminal, Task and Problems stay in a separate panel below the editor.
- `Cmd+[` and `Cmd+]` move one screen at a time, and also work on Dvorak and on keyboards without a bracket key.
- Checklist steps in the Task tab stay open while the worker continues, and Run details lists every step of a run whenever step progress is open.
- Runner names and the `EVAL` and `BLIND` markers are readable on every row, and long runner and model names wrap inside their card.
- Settings → Subscriptions (`Cmd+U`) shows quota pace, resets, login health and usage for each account across machines. Emails are masked until you reveal them.
- Eval cases link to their pull request, Jira ticket and commits, and show their live trials side by side against a baseline you can pin.
- Eval datasets and cases have tags you can edit in place and click to filter by.

## 0.2.1 - 2026-12-28

### New in this version

- Farmslot saves several named gateways in the encrypted connection file and switches between them from Command Center or Connection Settings. An existing connection becomes the first saved gateway.
- Slot View is one view with files, editor and chat side by side. The chat docks left, right or bottom, and its side and size survive a reload.
- Raw drops, documents and run evidence have syntax highlighting, and a `Prettify` button for JSON, JSON Lines, HTML and XML.
- Evals keeps filters and column headers in reach while lists scroll, counts live trials for each dataset and case, and imports past runs into a dataset.
- Chat shows your own messages apart from messages sent by other sessions and watches, and names the sender.

### Already in the 0.2.0 download of 2026-12-28, listed here for the first time

- Allow SQLite WebAssembly storage in the embedded Command Center.
- Verify person and service sign-ins before saving, and keep person access tokens in memory.
- Remove the retired checkout auth-file prerequisite from validation instructions.
- Use explicit test gateway profiles in desktop validation instructions.
- Docs refer to the recipe runner package as `@farmslot/recipe-runner` (renamed from `@farmslot/recipe-harness`).
- Allow the isolated embedded HTML report viewer while retaining script and origin separation.
- Use one shared navigation contract for the copy button, native menu, incoming links and saved views, covering run steps, reports, filters and family evidence.
- Copy links to selected Backlog items and Work Graph nodes, preserving their filters and open panels.
- Copy links to nested Config pages, including pool, project and flow selections.
- Expose the current-view copy action to the Electron UI, with `farmslot://` or `farmslot-dev://` full-view links preserving URL navigation state.
- Confirm before quitting, and fully exit after cleanup so a cancelled native quit cannot leave an invisible process blocking Dock relaunch.
- Document the shared checkout update action, local-edit protection and desktop rebuild requirements.
- Add Farmslot Dev with matching red Dock and menu-bar icons, purple production icons, separate settings and links, live frontend updates from local Vite, and bundled-UI recovery.
- Show pending decisions in the Dock badge and open `farmslot://` links to runs, gates and slots, with a native menu action to copy the current view link.
- A copied or saved run-list link uses the Sessions address, `#terminal?kind=run`. Links already saved as `#runs` still open the run list.
- Route inbound Companion native deep links (`/workspace/run/...`, `/workspace/slot/...`, `/evidence/...`, `/plan`, `/drops`, `/copilot`, `/work-graphs`, `/pr-automation`, `/workers`, `/native-file`) into their matching Command Center hash routes via `@farmslot/protocol/surfaces/view-links`.
- Add Find, Find Next and Find Previous (`CmdOrCtrl+F`, `CmdOrCtrl+G`, `CmdOrCtrl+Shift+G`) to the Edit menu, forwarded to the Command Center find bar.
- Add View → Toggle Sidebar (`CmdOrCtrl+B`). The Find, Toggle Sidebar, Back and Forward menu keys follow the shortcuts chosen in Command Center Settings.
- Stamp build metadata (`build-info.json`), sync SHA-256-verified Command Center UI bundles from the connected gateway while preserving the local `/cc/` origin, add GitHub Release update checks and `scripts/deploy-desktop.sh`, and stage only desktop runtime dependencies during macOS packaging to avoid monorepo traversal errors.
- Add native Back (`CmdOrCtrl+[`) and Forward (`CmdOrCtrl+]`) navigation in a new `History` application menu, with live enabled-state syncing and macOS trackpad `swipe` support (when "Swipe with two or three fingers" is enabled in macOS Trackpad settings).
- `Farmslot.app` includes `capture-helper` for window capture, and tells macOS why it asks for Screen Recording and Accessibility.
- Signed builds request only the JIT entitlement, and release checks cover the bundled helper.
- Remove the legacy password option from desktop Connection Settings and prevent saving raw passwords so desktop password sign-in routes through Command Center's protected device-session exchange.
- Refresh macOS app icons (`icon.png`, `icon-dev.png`) and menu-bar tray glyphs (`tray-icon.png`, `tray-icon-dev.png`) with the unified Farmslot Monolith F brand identity.
- Keep `Cmd+Q`, Application Menu Quit, and Tray Menu Quit protected by the confirmation dialog, while allowing programmatic, OS/update `before-quit`, and `SIGTERM`/`SIGINT` shutdowns to run clean non-blocking teardown and exit immediately.
- Auto-normalize `https://` and `http://` Gateway URLs to `wss://.../ws` and `ws://.../ws` in Desktop Connection Settings, surface a top-of-page Development UI recovery callout with a one-click "Use bundled UI" switch, and show inline connecting status while keeping the submit button responsive.
- Links to the connected gateway's own `/#...` and `/drops/<slug>` addresses open in the app, signed in, instead of in a browser that asks for a password or token
- Scope Farmslot Desktop's `frame-src` CSP directive dynamically to `'self'` plus the exact configured gateway HTTP origin so sandboxed Drop artifact iframes render inline without widening frame sources to arbitrary origins.
- Fix `desktop:copy-current-link` and persisted startup route restoration to strip private parameters, return a clear Command Center-only error on `/settings`, and tolerate OTA-newer UI routes/parameters without breaking Copy Link or resetting to `#fleet`.

## 0.2.0 - 2026-09-20

- Run Command Center as a macOS app with the shared web UI and an unsigned local installer.
- Remember your gateway login using macOS Keychain encryption, or keep credentials only until quit by turning Remember me off.
- See pending decisions and connection status in the menu bar, configure a global show/hide shortcut, and restore the last view and window position after quit or app replacement.
