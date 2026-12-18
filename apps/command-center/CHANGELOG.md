# Changelog

All notable changes to `@farmslot/command-center` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.23.0 - 2026-12-18

- Extend type-escape ratchet to block new `as unknown as` casts in test files and prune stale Command Center guidance.
- `scripts/cdp.mjs key` sends modifier chords (`Alt+Enter`, `Meta+Enter`) and `/` for keyboard proofs.
- Slot sandboxes run the dev stack without file watchers: gateway and node use their `start` scripts and the Command Center is built and served by `vite preview`. `FARMSLOT_DEV_WATCH=1` restores `tsx watch` and the Vite dev server; `yarn farmdev` is unchanged.
- Tighten type-escape baseline after removing legacy double assertions in Companion planning tests.
- A recipe with browser actions, run with a gateway profile, opens its own tab, in a browser context that ends with the run, and signs it in as the profile's principal. The browser's other tabs and sign-ins are not read or changed. The runner first checks that the gateway the tab selects, and the one behind its UI server, is the profile's gateway, and stores nothing otherwise. A sign-in that does not complete fails the recipe, and a recorded run records that tab, so it refuses an explicit recording window or process.
- `cdp.mjs` acts only on the tab that `FARMSLOT_CDP_TARGET` names, when it is set. Signed-in recipe runs set it for their commands.
- Native store proof and Co-Pilot probe select sessions through the chat view instead of the removed header switcher.
- Prune the removed `services/gateway/src/node-support/ensure.test.ts` double assertion from the type-escape baseline.
- A recorded recipe whose commands drive the browser records the tab they use when `capture-helper` is unavailable: the one `FARMSLOT_CDP_TARGET` names, or the only Command Center tab, on any route. With several tabs, or with `--record-pid` or a window name, which that recorder cannot follow, the run now stops and says so. It used to record the first tab on `#fleet`. The run's `cdp.mjs` commands act on that tab only, so they cannot drive another one while the video shows it.
- Recipe runs no longer change the browser's permissions. `cdp.mjs eval <hash> --clipboard-read <expr>` lets a page read the clipboard during that command only and leaves its other permissions alone. Copy buttons need only a focused tab, so `cdp.mjs focus` no longer grants clipboard access or reports `clipboardGranted`; that grant ended with the command.
- Drop the type-escape baseline entry for the session usage transcript reader, which no longer casts.

## 0.22.1 - 2026-12-08

- Document the unified cross-app URL contract and deterministic `yarn quality:view-links` gate in `apps/command-center/CODE_QUALITY.md`.

## 0.22.0 - 2026-12-07

- Refresh Command Center code-quality documentation to link to the canonical root `CODE_QUALITY.md` and prune tracked PR evidence dumps.
- Expand the production type-escape ratchet to discover all workspace `src/` roots (including `apps/companion/src` and all `packages/*/src`) and fix the `apps/command-center/ui/src/dev/` ignore prefix.
- Remove 52 unreferenced ad-hoc probe files (`probes/` and `scripts/probes/`) and 16 dead one-off proof/fixture/backfill scripts under `scripts/`, backed by a new `quality:orphan-probes` CI guard.
- Update the offline dispatch proof selector to target the new header `Compare against a run` toggle (`dispatch-compare-toggle`).
- Update `prove-native-slot.mjs` busy-turn proof to enter the queued message before clicking the contextual `Queue` button.
- Update worker interface probe copy to CLI Terminal and Farmslot Chat
- Remove the retired `services/gateway/src/methods/run.ts:as-any:as any` entry from `scripts/type-escape-baseline.json` after decomposing `methods/run.ts`.
- Prune removed `services/gateway/src/runs/store.ts:as-any` entry from `apps/command-center/scripts/type-escape-baseline.json` after eliminating legacy `as any` casts during Wave 4B-2 decomposition.
- Prune stale `packages/slot-config/src/config.ts:as-unknown` baseline entry from `apps/command-center/scripts/type-escape-baseline.json` after eliminating the type escape during Wave 9A-1 decomposition.

## 0.21.0 - 2026-12-02

- Update Command Center sign-in to exchange passwords and pairing codes for device sessions via one unified credential field and update CDP login helpers to target `.auth-secret`.

## 0.20.11 - 2026-11-25

- New Co-Pilot browser proof (FARMSLOT_LAYOUT_COPILOT=1 with prove-stable-layout): at 1005x504 with settings open and a running transfer, a pending approval's title and Approve button are visible and clear of the bottom rows, and a click delivers native.session.respond. Proof scripts share one probe polling helper that fails on page errors.
- The offline-runs proof's replaced node peer answers `NODE_SHUTTING_DOWN` before its replacement connects, as a stopping node does, now that the gateway refuses a second live node for a machine.
- The type-escape baseline drops the gateway orchestrator's `as any` entry, which the gateway's typed prepare-failure reads removed.

## 0.20.10 - 2026-11-21

- Add a connected browser probe for recording timeline paging, verified playback and link restore.

## 0.20.9 - 2026-11-19

- Show the active recipe breadcrumb and overall progress in the Command Center browser recipe HUD.

## 0.20.8 - 2026-11-18

- Align the hosted command layer with protocol 0.90.0 and the ancestry SDK cohort.

## 0.20.7 - 2026-11-18

- Add a read-only browser proof over a supported import of a real retained run for artifact content search.
- Add a connected-browser proof for review rounds, failed attempts, retained findings and their following fix.

## 0.20.6 - 2026-11-18

- Add an owned native-worker browser proof for host selection, reload, queued delivery and structured question answers.
- Show the active recorded child checklist beneath its parent progress in Run Detail, keeping parent and child counts separate.
- Add a reusable connected-browser check for background refresh renders, DOM replacements and pinned-card flashing.
- Restore the selected run detail's viewing position after refresh and respect the viewer's own scrolling.
- Add a read-only browser proof that run navigation drops the previous checklist's URL choices.
- Preserve verified browser gateway selection across UI default changes and gateway restarts, restoring existing implicit device sign-ins.
- Keep History and Load run fixed in the slot header when run status and available actions change.
- Keep the slot workspace steady and quiet during refresh, with styled controls and delayed notices.
- Keep a live acknowledgement recipe that matches the displayed time to a worker signal before the first checklist completion.

## 0.20.5 - 2026-11-16

- Keep expected missing or pending observations neutral across run and slot panels, while preserving real read and ledger parse errors.

## 0.20.4 - 2026-11-15

- Extend the acceptance-panel proof to distinguish live preparation without a watch from a genuine red ledger read failure.
- Keep a live HTTP and browser recipe for empty, missing and populated operation logs.
- Add a read-only live recipe for acceptance criteria during task preparation and after task creation.
- Add a connected-browser recipe for publication errors, saved-review retry and fresh Post recovery through a private gateway and loopback provider.
- The type-escape baseline records the gateway project-config merge as an explicit untyped value, the same value `JSON.parse` returned there before.
- Add a live proof recipe for folder browsing, type filters, search and previews on real runs with 100 or more retained artifacts.

## 0.20.3 - 2026-11-14

- Configuration proof scripts expect pool and project.json backups under `<home>/state/config-backups/`.

## 0.20.2 - 2026-11-13

- Add a live-run browser proof for checklist step detail.
- Add a validation probe for incomplete family pricing.
- Add a live browser check for review execution placement using shared candidate-source routing.
- Preserve SQLite transaction failures and automatically replace a failed browser worker so cached run data resynchronizes without a reload.
- Add repeatable browser proofs for durable storage recovery, schema isolation and gateway resynchronization.
- Browser profile cleanup and the slot-facts live proof read the gateway's fleet stale threshold (now 10 minutes) from the protocol package instead of a 5-minute copy.
- Make the upstream-collectors proof fixture answer the status-check query in the shape the gateway reads, so the PR list can be proven against it again.
- The progressive gate proof script waits for the gateway's now-asynchronous sign-in checks.
- Proof scripts read GitHub through a local HTTP fixture instead of a fake `gh`.
- Add CDP probes that measure native chat render cost per streamed delta and check follow, jump to latest, fold collapse and search on a long timeline.

## 0.20.1 - 2026-11-08

- Add a repeatable browser check for offline-storage failure notices and recovery after reconnecting.

## 0.20.0 - 2026-11-07

- Recognize native conversation launch and send actions in planning validation.
- Use valid compatible node declarations in the canonical inventory proof.

## 0.19.0 - 2026-11-06

- Keep the operator UI mounted across stack restarts without disabling hot reload in isolated worker stacks.

## 0.18.0 - 2026-11-06

- Add a read-only browser probe for the family session-usage panel.
- Add a reusable read-only probe for shared view restoration and cached review history.
- Open release review for selected eligible slots from the shown fleet while a fresh read is pending. Release still requires current workspace inspection.
- Fit run terminals to their panels, refit on resize and load xterm’s complete styles so measurement glyphs stay hidden. Progress notices are quiet without a source and use one short failure line with a shared styled Retry.
- Retain saved views with a discreet offline indicator and recover automatically after gateway outages, focus and network changes.

## 0.17.0 - 2026-11-04

- Start native conversations from a prompt, a filtered workspace or custom directory on a catalogued machine, and shared harness/model/effort controls.
- Let the co-launched dev node use a separate native owner while preserving the gateway owner and inherited node credentials and native-state base.
- Validate review-round grouping and the single acceptance-criteria collapse against real recorded run data.
- Share durable offline storage across Command Center tabs, including reloads and closing the first tab, without a memory-fallback notice.

## 0.16.0 - 2026-11-03

- The offline run-detail probe finds the results card's Sync artifacts button by its new label (F313).
- Give an owned gateway outage 90 seconds to restart, so a slow watcher restart no longer reads as a lost gateway.
- Prove acceptance criteria stay absent before task creation and real read errors remain visible afterward.
- Add a recorded browser recipe for remembered worker panel disclosure and stable conversation read status.
- Add the isolated stable-layout browser recipe and blocking UI review checklist rule.
- Add a rendered-row probe for finished workers waiting for their monitor and for stale or unavailable checklist observations.
- Add an opt-in read-only snapshot and offline route sweep so both operator clients can verify stored screens without stopping the live gateway.
- The fleet proofs follow Fleet opening as a table. The recovery proof selects its slot row, opens the release review from the toolbar and releases that row there, and the scroll proof reaches the last table row; both pin `view=list`. A new browser proof, also a node in the fleet recovery recipe, releases exactly the ticked rows. The offline fleet proof keeps a card leg, then reads the bulk action in the table with its owned row ticked. The gate proof pins `view=list` and selects every row before it opens the review. The progress-reader proof still opens `#fleet?view=card`.
- Add a live HTML report proof that clicks every video link, checks authenticated playback and seeking, and keeps the report sandbox opaque.
- Validate live run-detail review ordering, empty-panel visibility and layout stability during refresh.

## 0.15.1 - 2026-10-29

- Add the conditional-edits browser proof: hashed and run-bound saves, a refused save with both versions, stale-run drafts, worker writes after a save, typing during a save, read-only editors without the capability or on a node that cannot check edits, no draft sent on reconnect, drafts deleted with their count on sign-out and principal change, an untracked file opened offline, and the slot PR, review threads and slot PR recovery paths.
- Add the offline gate-review browser proof: prefetch order and the stop after a refusal, a pending gate opened offline with both sides held, an untracked file prefetched while an ignored `.env` is never read or stored, and fix-loop bytes. The client-store baseline gains a gate phase that counts gateway frames plus run-artifact bytes and names where the diff came from.
- Prove fast fleet bootstrap independently of background workspace completion, retaining admission bounds and release guards.
- Prove criterion confirmation, reversible drafts across reloads, and approval through the browser and existing gate actions.
- Update the fleet recovery proof for automatic published-slot reuse and explicit local-work confirmation.
- Prove progressive gate and fleet reads, package-revision recovery, reduced probe costs, and bounded local fingerprint admission through the browser and gateway.
- Keep the shared gateway running across source edits while preserving watch mode in isolated validation stacks; apply shared gateway updates through deployment.
- Prove fleet release and update through a real browser action followed by unrestricted scored dispatch.
- Prove shared-link deployment binding and exact run, retained file and collection receipt through the existing browser tools.
- Add read-only CI-watch card proof for check counts and live poll/timeout text.
- Add a read-only browser probe for completed checklist durations and live step timing.
- Verify compact source and covered-ticket rows with one and six tickets; show shared total and current-step elapsed time on the existing metadata line.
- Prove Ask reviewer routing and failed-refresh publication blocking through the browser.
- Prove linked-ticket search and pasted additional-ticket keys through the browser.
- Let browser proofs set an exact narrow viewport and system appearance.
- Verify blocked review-fix recovery through the existing Resume control and its rendered active state.
- Prove frozen review finding navigation, review/fix timelines and native session tabs through the connected operator views.
- Restore shared review finding links at their exact file and line, with explicit unavailable-source states.
- Add connected review-history proof for round details and recorded fix diffs.
- Add a connected review-workspace probe for exact line-comment reveal, highlight and inline comment display.
- Add terminal-entry proof for exact reviewer pane navigation and finished-run availability.
- Add a publication-gate probe for inline finding actions, retained WARM settings and touch-sized controls without submitting a review.
- Add a live canvas probe for the current actor, elapsed time, completed rounds and bounded labels.
- Add reproducible client-store measurements and live storage proofs for browser OPFS, reload, cross-tab deletion, remote HTTP fallback and desktop WASM, plus review command, cold-view, slot/branch/node/resource-writer, fleet-freshness and planning/PR/assessment/analytics authority proofs. CDP form fills accept sensitive input through stdin without placing it in process arguments.

## 0.15.0 - 2026-10-19

- Agentic recipe runs (`scripts/agentic/run-recipe.mjs`) keep their capture-helper recorder from waiting for the host capture slot (`captureSlotWaitMs: 0`), as before: a host where another slot is recording falls back to the CDP recorder at once.

## 0.14.0 - 2026-10-16

- Disable Chrome's macOS code-signing clones for isolated launches and reap stopped per-port profiles only when browser and slot ownership are clear.
- Worker launch preparation disables automatic commit trailers while preserving the active CLI configuration.
- Let the CDP select helper choose shared execution chips and verify their selected value.
- Run automation and proof helpers with explicit gateway profiles.
- Bind task recipe claims to registered criteria and transport only successful selected results through the shared task ledger.
- Add a connected roadmap delivery probe for grouping, filters and projected PR links.
- Clarify stored-profile requirements for shell-exported CLI gateway URLs.
- Dev and sandbox stacks discard inherited node/gateway credentials, auth mode and bind host before loading checkout-local configuration, so an auth-free sandbox cannot reuse its parent gateway token. Physical-device LAN sandboxes need their own local-auth configuration.

## 0.13.1 - 2026-10-05

- The recipe scripts import `@farmslot/recipe-runner` (renamed from `@farmslot/recipe-harness`), and `test:recipe-harness` is now `test:recipe-runner`.
- The recipe runner places its recording window over its own CDP port (`@farmslot/adapter-web`) instead of AppleScript on whichever "Google Chrome" is frontmost, so it no longer activates or moves the operator's own Google Chrome. Connecting to the page still calls `Page.bringToFront`, which can bring the recipe Chrome to the front. Page selection and the CDP browser pid come from the same package.

## 0.13.0 - 2026-09-27

- The Command Center recipe runner supports `ui.scroll_to` and `--stop-after-node`.
- Let the CDP click helper follow explicit shadow-root selectors in assessment browser proofs.

## 0.12.0 - 2026-09-17

- The run-session-command probe asserts copy affordance, the paste-on node, and `data-copy-state` instead of execute-looking button labels.
- Let CDP checks accept or dismiss a confirmation only when its message matches the expected action.
- Add real browser clicks to the CDP helper for fullscreen and other user-gesture checks.
- Update native dispatch probes for the worker-interface button controls.
- Add live validation controls for native worker profiles, conversation history, account changes, and load-balancer-backed Copilot alongside terminal runners.

## 0.11.0 - 2026-09-13

- Validate native workspaces across execution nodes, with reliable sequential selections and full page reload checks.
- Add CDP text-entry, native-select, and browser-resize controls for validation of agent workspaces.
- Support PR automation validation through live gateway assertions in browser recipes.

## 0.10.0 - 2026-09-08

- feat(probes): `recipe-rerun-device-target` drives the inventory-backed device picker and the platform selector with real events, including the physical Android device and its configured slots, and keeps the free-text fallback assertions.
- chore(scripts): the live pressure-admission proof reads the gate mode from the gateway and records whether the refusal was enforced or advisory, matching the opt-in host-pressure admission.
- feat(probes): add `runtime-capability-claim-queue`, which reads the Slot View capability panel from live gateway data and asserts the queue position and blocking owner painted for a fleet-scoped claim waiter, and that no queue line is painted when nothing is queued. The capability panel and Run Detail also distinguish a granted claim — reserved for this run, provider not started — from a queue place behind another run, so a reservation that stalls is not painted as an acquire in flight.
- feat(probes): add `recipe-rerun-device-target`, which drives the replay controls' device target with real select, input, and click events and asserts the `recipe.rerun` frame the component puts on the wire — a shell-bearing identity is refused before any frame is sent, switching the key sends only that key, and an empty field sends no target at all. Add `run-posture-device-target-row`, which renders the shipped Run Detail posture renderer and asserts the resolved device is painted on the device capability row only, in the protocol's key order.
- probe(gate-park): `probes/run-gate-park-surfaces.js` drives a real free-slot park and restore and asserts the Run Detail gate-park block, gate notice, and slot badge from the rendered DOM.
- feat(probes): add the `machine-pause-retained-resource-label` probe, which reopens the machine pause dialog through its own controls, switches it to release mode, and reads what an operator sees for a manifest resource the project catalog keeps running, plus the parked-record summary that must not flag that resource as an unexpected residual.
- feat(probes): add the `run-resource-posture` probe, which reads the Run Detail posture summary and capability rows from the rendered page and drives the human-gate posture preview through the real UI path, and the `run-resource-posture-surfaces` probe, which drives the backlog `waitPolicy` field and a live warm-provider Stop through real clicks, verifying each outcome against the Gateway and releasing its own lease afterwards.
- feat(probes): add the `run-posture-gate-choice-honored` probe, which stages a real run at `operator-wait` with a pending human decision, clicks each gate choice, and checks the Gateway's own preview render — `project-default` must not be flagged as unhonoured for deferring, and a refused `free-slot` must still report its rejection.
- feat(probes): `cdp.mjs focus <hash>` fronts a tab and grants clipboard access so probes can exercise real copy buttons; add the `run-session-command` probe for the Run Detail runner-session panel.

## 0.9.0 - 2026-08-21

- feat(dispatch): add reusable live proof and browser probes for sustained-pressure rejection, audited override, warm history, and the pressure dispatch-gate control (MANUAL-000109).

## 0.8.0 - 2026-08-20

- test(machine-pause): add the Command Center CDP proof probe for machine-scoped pause, release, residual, and restore controls.

## 0.7.0 - 2026-08-20

- feat(resources): add filter-aware core-normalized pressure trends, expandable process attribution, watch-state guidance, and selectable two-step idle cleanup previews with exact-target revalidation.
- fix(dev): make the root `yarn dev` command use the canonical Command Center `farmdev` launcher and update operator instructions.
- fix(copilot): update the live CDP probe for the terminal-first retained runtime, exact worker binding, compact controls, and removed legacy composer.
- feat(runtime-capabilities): add Gateway lifecycle smoke tools, a browser/CDP probe, and reusable Companion on-demand lifecycle proof.
- fix(copilot): keep contextual prompts and runner output in the canonical shared transcript, and normalize private terminal control sequences completely (MANUAL-000071).

## 0.6.0 - 2026-08-10

- chore(scripts): `cdp.mjs` gateway RPC timeout is configurable via `FARMSLOT_RPC_TIMEOUT_MS` (default unchanged) so long RPCs like `slot.prepare` can be driven from the helper (MANUAL-000085).
- test(probes): self-checking CDP probe for the execution-template picker dev-harness state (MANUAL-000076).
- fix(pairing): mint one device code per multi-address Companion QR instead of one independently redeemable code per address.
- fix(pairing): require an explicit existing-principal or new-service-principal authority before generating a Companion QR.
- test(review-recovery): add a read-only CDP probe for active and inactive operator-required banner rendering.
- chore: type-escape baseline pruned — `fleet/state.ts` no longer contains `as any` casts (RawSlot honest optionality).
- refactor: rename the branch-maintenance flow `merge-main` → `update-branch` in the orphan-run backfill flow map.
- chore: recipe operational gate runs the hook-expansion tests from their new `@farmslot/slot-config` home.
- chore: prune the type-escape baseline entry for `packages/cli/src/gateway-client.ts` (file is now escape-free).

## 0.5.0 - 2026-08-06

- feat(recipe): expose opt-in full-page `ui.capture_surface` evidence in the Command Center recipe runner
- feat(recipe): execute declared swipe, pan, drag, and long-press actions through the Command Center CDP transport
- feat(inventory): shared work-inventory table shell + probe for Backlog/Roadmap/Work Graph/Runs migration (MANUAL-000074)
- fix(workflows): show active independent-review/fix work instead of a premature publish gate, reuse shared decision actions, turn Backlog into a sortable live-run-aware table with status counts, display flow types with the Runs palette, identify projects in Backlog/Roadmap/Run rows, and report the effective Grok model
- feat: fleet Setup recipe evidence for per-node runner seats (bind label + CodexBar/native identity), including a dismiss-What's-new helper so CDP recipes can open the Setup modal reliably

## 0.4.0 - 2026-07-27

- fix(debug-chrome): reuse a CDP session only when the browser holding the profile also owns the listening socket at the probed address; refuse otherwise instead of driving an unrelated browser. `cdp.mjs` connects to that same address (`FARMSLOT_CDP_HOST`, default 127.0.0.1)
- feat(debug-chrome): add `--slot/--pool/--port/--profile/--url/--headless/--timeout/--help`, and key the default profile by port so slots with different CDP ports can run concurrently
- Align embedded recipes and actions with the strict Action Manifest v1 contract
- feat: run composable Recipe v1 documents with strict manifests, typed parameters, and library dependency resolution
- fix: pass only recipe-declared runtime context from Farmslot hooks
- fix: resolve adjacent task recipe libraries and propagate invocation trust into their dependencies
- fix: defer artifact creation and Chrome capture preparation until after recipe trust preflight
- fix: `yarn dev` co-launches the local `@farmslot/node` agent alongside gateway + UI, and `scripts/dev.sh` derives `GATEWAY_URL` from `GATEWAY_PORT` (with a fail-hard guard when the port is already bound), so dev machines no longer sit NODE DEGRADED

## 0.3.0 - 2026-07-13

- passive UI observation support to the Command Center recipe runner

## 0.2.1 - 2026-07-03

- Default `yarn farmdev` to `GATEWAY_HOST=0.0.0.0` when gateway token auth is configured.
- Reuse an existing same-origin Command Center CDP tab for validation navigation and resolve the default debug URL from the configured dev port.
- Add local debug launcher support for the configured Command Center dev port.

## 0.2.0 - 2026-07-03

- Add ALPHA maturity labels to under-tested Command Center surfaces, a version details modal, and progressive Doctor section refreshes.
- Show Command Center package version and git identity in the sidebar footer for demos.

## 0.1.1 - 2026-07-02

- Document manual release-cut workflow and wire fs-release-cut skill for operator release planning
