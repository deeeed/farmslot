# Changelog

All notable changes to `@farmslot/adapter-web` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.19.46 - 2027-01-01

- Align workspace dependency ranges with the @farmslot/adapter-sdk@0.34.0, @farmslot/protocol@0.101.0, @farmslot/recipe-runner@0.55.0 release cohort.

## 0.19.45 - 2026-12-29

- Align workspace dependency ranges with the @farmslot/adapter-sdk@0.33.0, @farmslot/protocol@0.100.0, @farmslot/recipe-runner@0.54.0 release cohort.

## 0.19.44 - 2026-12-28

- Align workspace dependency ranges with the @farmslot/adapter-sdk@0.32.1, @farmslot/protocol@0.99.0, @farmslot/recipe-runner@0.53.1 release cohort.

## 0.19.43 - 2026-12-27

- Web dapp launch in a blind trial without a trial CDP port resolves the slot's browser port as an ordinary launch does.
- Web dapp launch uses the trial's `RECIPE_CDP_PORT` for every blind eval capsule worker (`FARMSLOT_BLIND_TRIAL=1`); only an active Seatbelt still selects the in-sandbox browser launch.

## 0.19.42 - 2026-12-18

- The web dApp process probes read process arguments through the shared `@farmslot/protocol` reader, which runs Python isolated from the caller's `PYTHON*` variables.

## 0.19.41 - 2026-12-08

- Active-development baseline; add user-facing changes here before release or package publication.
- Align published workspace dependency ranges with the `@farmslot/protocol@0.95.0` cohort (`@farmslot/protocol@0.95.0`, `@farmslot/adapter-sdk@0.31.8`, `@farmslot/recipe-runner@0.52.11`).

## 0.19.40 - 2026-12-07

- Align workspace dependency range with `@farmslot/protocol@^0.94.0`, `@farmslot/adapter-sdk@^0.31.7`, and `@farmslot/recipe-runner@^0.52.10`.

## 0.19.39 - 2026-12-02

- Clear detached browser launch quarantine markers when synchronous `open` or `spawn` fails and no process holds the target profile, preventing permanent profile/port quarantine after transient launch failures such as a locked macOS GUI session.

## 0.19.38 - 2026-11-30

- Depend on `@farmslot/adapter-sdk` 0.31.5, so consumers resolve one copy of `@farmslot/protocol` and `@farmslot/recipe-runner`.

## 0.19.37 - 2026-11-30

- Without a named account, the web-dapp launch keeps the browser's current account, else the fixture's first one, instead of assuming `dev1`.

## 0.19.36 - 2026-11-26

- Recover Web DApp launches when the saved browser has lost its app tab or shows an error page, using the existing profile and network protections.

## 0.19.35 - 2026-11-25

- Uses recipe-runner 0.52.5: `ui.wait_for` on a busy page ends with its own timeout instead of a raw CDP timeout.

## 0.19.34 - 2026-11-25

- Republished in the 25 Nov cohort release with the other @farmslot packages, so an install resolves one copy of each.

## 0.19.33 - 2026-11-24

- A Terminal (web-dapp) launch with no display choice runs headless when the macOS session is locked, instead of refusing with SESSION_LOCKED. Headful stays the default when the screen can paint; an explicit `--headful` or `TERMINAL_HEADLESS=0` on a locked session still refuses.

## 0.19.32 - 2026-11-24

- The injected wallet presented as MetaMask also answers the extension's window streams (`metamask-provider` and the `metamask-multichain-provider` session API), so apps that log in through `@metamask/connect-multichain`, such as the Web Terminal's Web3Auth login, finish starting and can connect.

## 0.19.31 - 2026-11-23

- Pin the Recipe Runner 0.52.2 cohort.

## 0.19.30 - 2026-11-21

- Pin the Protocol 0.92.0 producer cohort.

## 0.19.29 - 2026-11-21

- Pin the pending flow and recording timeline producer cohort.

## 0.19.28 - 2026-11-19

- Pin the structural inventory SDK cohort while retaining public protocol 0.91.0.

## 0.19.27 - 2026-11-19

- Pin the qualified invocation-timing SDK cohort with exact package dependencies.

## 0.19.26 - 2026-11-19

- Pin the shared composed-evidence SDK dependency cohort for consistent viewer data.

## 0.19.25 - 2026-11-18

- Align published dependencies with @farmslot/adapter-sdk 0.28.7, @farmslot/protocol 0.90.0, @farmslot/recipe-runner 0.48.0.

## 0.19.24 - 2026-11-18

- Update the exact dependency cohort for prepared recipe trees and overall progress.

## 0.19.23 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.

## 0.19.22 - 2026-11-17

- Align exact dependency pins with the JSON proof diagnostic release.

## 0.19.21 - 2026-11-17

- Align exact dependency pins with the implementation-isolated prepared-cache release.

## 0.19.20 - 2026-11-17

- Align exact dependency pins with the task-bound recipe evidence producer patch.

## 0.19.19 - 2026-11-16

- Align exact dependencies with the prepared-source-witness patch cohort.

## 0.19.18 - 2026-11-16

- Align exact package dependencies with the protocol 0.87.0 and adapter SDK 0.28.0 cohort.

## 0.19.17 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.1, runner 0.46.19 and runtime 0.48.2 release cohort.

## 0.19.16 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.19.15 - 2026-11-15

- Release provisional browser quarantine after a launch with the exact nonce times out and its profile processes are confirmed stopped, so a temporary CDP readiness failure does not permanently block later launches. Unseen detached submissions remain quarantined.

## 0.19.14 - 2026-11-15

- Align exact package dependencies with the protocol 0.85.0 and runtime 0.48.0 release cohort.

## 0.19.13 - 2026-11-14

- Align published dependencies with the protocol 0.84 and runtime 0.47 release cohort.

## 0.19.12 - 2026-11-13

- Update shared adapter/runtime dependencies for unchanged-call plan reuse.

## 0.19.11 - 2026-11-13

- Resolve a python3 shim (asdf, pyenv) to its real interpreter once, ignoring executable overrides and keeping the install-stub guard, and give python probes a 15 s budget, so a loaded host no longer fails launch or readiness with `ETIMEDOUT`; a failed rollback or focus-check probe no longer replaces the launch error.

## 0.19.10 - 2026-11-13

- Republish against protocol 0.83.2, recipe-runner 0.46.15 and adapter-sdk 0.27.5 so consumers load one copy of each.

## 0.19.9 - 2026-11-13

- Republish against recipe-runner 0.46.14 so consumers load one copy of it, with blind Mobile CDP broker sockets routed into the trial directory.

## 0.19.8 - 2026-11-12

- Launch blind trial browsers on their allocated recipe CDP endpoint while configured slot endpoints remain protected.
- Inspect owned browser processes without setuid ps, recheck authorized process identities before teardown, reject unusable Python helpers without opening install dialogs, and launch blind-trial Chrome directly under the verified outer seatbelt.

## 0.19.7 - 2026-11-10

- Republish against recipe-runner 0.46.12 so consumers load one copy of it, with the fixed-element visibility fix.

## 0.19.6 - 2026-11-09

- Align protocol 0.83.1 and its matching dependency set so legacy path tools keep JSON output clean with one protocol instance.

## 0.19.5 - 2026-11-09

- Republish against adapter-sdk 0.27.0 so installed consumers use one copy of each Farmslot dependency.

## 0.19.4 - 2026-11-09

- Republish against protocol 0.83.0 and the matching worker package set so consumers load one copy of each Farmslot dependency.

## 0.19.3 - 2026-11-09

- Wallet accounts: a `RECIPE_WALLET_DERIVED_ACCOUNTS` entry with the same name, secret and index as a fixture account is that account, not a second one; another name for a listed index stays an alias. Two different accounts with one name are refused at load (`wallet fixture has 2 accounts named …`), naming both sources. A recipe-library registry entry for `dev1` no longer gives Core Perps actions two `dev1` accounts.

## 0.19.2 - 2026-11-09

- Republish against protocol 0.82.3 and the matching runtime package set so consumers load one copy of each Farmslot package.

## 0.19.1 - 2026-11-08

- Republish against protocol 0.82.2 and the current package set, so consumers load one copy of each Farmslot package.

## 0.19.0 - 2026-11-06

- Web-dapp wallet accounts: a mnemonic entry yields every account its `count` names (`names[]`, else dev1, dev2, ...), and `--account` selects one by name or address. A host can add named derivations of a fixture secret at a higher HD index through `RECIPE_WALLET_DERIVED_ACCOUNTS`; a declared address that does not match is refused. `browser.json` records the account's fixture secret name and index.

## 0.18.0 - 2026-11-05

- Run ordinary websites in an owned extension-free browser with shared CDP actions, screenshots and whole-run recording. Existing extension launches retain their lifecycle.

## 0.17.7 - 2026-11-04

- Check host-resolver blocking in an owned blank document so strict application CSP needs no harness-only source. Keep application HTTP and WebSocket blocking checks unchanged.

## 0.17.6 - 2026-11-04

- Align published dependencies with the native delegation and recording-tail release cohort.

## 0.17.5 - 2026-11-03

- Align published dependency pins with the coordinated protocol, recorded-evidence and duplicate-timestamp timeline fixes.

## 0.17.4 - 2026-11-02

- Clock-marker midpoint sync comes from `@farmslot/recipe-runner` 0.46.4's shared helper; no behaviour change.
- Align `@farmslot/recipe-runner` 0.46.4 and `@farmslot/adapter-sdk` 0.26.1.

## 0.17.3 - 2026-11-02

- Align `@farmslot/recipe-runner` 0.46.3, `@farmslot/adapter-sdk` 0.26.0 and `@farmslot/protocol` 0.74.10.

## 0.17.2 - 2026-10-29

- Align protocol 0.74.0, adapter-sdk 0.25.2 and recorder runtime 0.46.2.

## 0.17.1 - 2026-10-21

- Align with `@farmslot/protocol` 0.61.0, `@farmslot/recipe-runner` 0.46.1, `@farmslot/adapter-sdk` 0.25.1.

## 0.17.0 - 2026-10-20

- The web-dapp HUD shows the current intent as a 16px main line with no RUN badge, whole in a 500px card that grows instead of clipping it, and the step that just finished as one muted `✓`/`✗` line. A finished run reads `Recipe passed` or `Recipe failed` in the outcome colour.

## 0.16.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.59.0, `@farmslot/adapter-sdk` 0.24.0 and `@farmslot/recipe-runner` 0.45.0.

## 0.15.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.58.0, `@farmslot/adapter-sdk` 0.23.0 and `@farmslot/recipe-runner` 0.44.0.

## 0.14.0 - 2026-10-19

- Align with `@farmslot/adapter-sdk` 0.22.0 and `@farmslot/recipe-runner` 0.43.0.

## 0.13.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.57.0, `@farmslot/adapter-sdk` 0.21.0 and `@farmslot/recipe-runner` 0.42.0.

## 0.12.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.56.0, `@farmslot/adapter-sdk` 0.20.0 and `@farmslot/recipe-runner` 0.41.0.

## 0.11.0 - 2026-10-19

- Align with `@farmslot/adapter-sdk` 0.19.0 and `@farmslot/recipe-runner` 0.40.0.

## 0.10.20 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.5 and `@farmslot/recipe-runner` 0.39.5.

## 0.10.19 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.4 and `@farmslot/recipe-runner` 0.39.4.

## 0.10.18 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.3 and `@farmslot/recipe-runner` 0.39.3, whose full-run recording starts before the first proof node.

## 0.10.17 - 2026-10-18

- Align with `@farmslot/protocol` 0.55.0, `@farmslot/adapter-sdk` 0.18.2 and `@farmslot/recipe-runner` 0.39.2.

## 0.10.16 - 2026-10-17

- Align with `@farmslot/recipe-runner` 0.39.1, whose network capture summaries redact credential-like path segments.

## 0.10.15 - 2026-10-17

- Browser launch and validation read the whole process table with a 16 MB buffer instead of Node's 1 MB default. On a host with many booted simulators (over 1 MB of `ps` output), every launch failed with `spawnSync ps ENOBUFS`. This covers the profile-owner scan and the launch-tree scan.

## 0.10.14 - 2026-10-17

- Align the worker dependency set with Send back repairs and Protocol 0.54.0.

## 0.10.13 - 2026-10-16

- Align the worker dependency set with parent acceptance inheritance and Protocol 0.53.0.

## 0.10.12 - 2026-10-16

- Align the worker dependency set with Protocol 0.52.0 and default pipeline visual review.

## 0.10.11 - 2026-10-16

- Align the worker dependency set with Protocol 0.51.0.

## 0.10.10 - 2026-10-16

- Consume the recipe-runner 0.38.1 still-filename fix throughout the worker dependency set.

## 0.10.9 - 2026-10-16

- Align the worker dependency set with Protocol 0.50.0 and the qualified one-tap visual review readers.

## 0.10.8 - 2026-10-16

- Align the worker dependency set with Protocol 0.49.0 person-device sessions.

## 0.10.7 - 2026-10-15

- Disable macOS code-signing clones across isolated browser launches, merging existing disabled features; let profile cleanup locks retain live owners without a probe-age timeout.

## 0.10.6 - 2026-10-15

- Use the operator-wait runtime and protocol dependency set.

## 0.10.5 - 2026-10-15

- Consume the plain `ProjectRuntime` and `ActionCatalog` contracts.

## 0.10.4 - 2026-10-15

- Align the published dependency set with protocol 0.47.0 initial resource proof modes.

## 0.10.3 - 2026-10-15

- Align the published dependency closure with protocol 0.46.0 and the merged runtime fixes.

## 0.10.2 - 2026-10-15

- Share the wallet screenshot HUD's bottom-dock layout, reserving footer space and restoring page padding when cleared or replaced.

## 0.10.1 - 2026-10-15

- Align the installed dependency closure with protocol 0.45.0 and retained-run stack attachment.

## 0.10.0 - 2026-10-15

- Include browser chrome and extension side panels in unrecorded web-dapp screenshots through the owned browser's native capture, with CDP fallback.

## 0.9.2 - 2026-10-15

- Align the installed worker dependency closure with protocol 0.44.0 and provenance-bound branch maintenance.

## 0.9.1 - 2026-10-14

- Align public dependencies with protocol 0.43.1 and its optional HUD conformance guard.

## 0.9.0 - 2026-10-14

- Preserve explicit built-in bridge declarations without adding overlay installer leaves, while retaining verification and existing overlay defaults.

## 0.8.3 - 2026-10-14

- Align runtime dependencies with recipe-runner 0.34.1 so installed adapters and recipe hosts use one engine version.

## 0.8.2 - 2026-10-14

- Use the coordinated recipe release for content-based dependency readiness and engine-owned evidence manifests.

## 0.8.1 - 2026-10-14

- Use the coordinated recipe-engine release for immutable package closeout and engine-owned publication manifests.

## 0.8.0 - 2026-10-13

- Honor HUD top/bottom placement through automatic progress and capture the painted final outcome.

## 0.7.2 - 2026-10-12

- Record web-dapp recipes through the shared recorder, selecting only the owned browser on the requested CDP port.

## 0.7.1 - 2026-10-12

- Update shared runtime dependencies for corrected keyboard events and bounded log observations.

## 0.7.0 - 2026-10-12

- Collect opt-in rendered HUD observations around screenshot capture for live conformance.
- Keep recipe HUD intent on two bounded lines through the shared display policy, with authoring warnings above 80 characters and errors above 120.

## 0.6.10 - 2026-10-11

- Align published runtime dependencies with recipe-runner 0.29.0 for shared cancellation and execution.

## 0.6.9 - 2026-10-11

- Align the adapter-sdk and recipe-runner dependencies with 0.8.5 and 0.28.5 so consumers resolve one copy.

## 0.6.8 - 2026-10-10

- Publish with adapter-sdk 0.8.4 and recipe-runner 0.28.4 so consumers share one dependency copy. No code change.

## 0.6.7 - 2026-10-10

- Publish with adapter-sdk 0.8.3 and recipe-runner 0.28.3 so consumers share one adapter-sdk and one recipe-runner copy. No code change.

## 0.6.6 - 2026-10-09

- Fix: Chrome for Testing (`load-extension` mode) now launches with `--enable-unsafe-extension-debugging`, as branded Chrome already did. When the loaded extension called `chrome.runtime.reload()` (the MetaMask webpack dev server does on every background rebuild), Chrome 147 re-registered it as an unpacked extension and disabled it (`DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION`) because developer mode was off. The disable was saved in the slot profile, so every later launch showed `<id> is blocked` (`ERR_BLOCKED_BY_CLIENT`). The flag only prevents this. A profile that is already disabled stays disabled when relaunched with it.
- Fix: every fresh launch drops the profile's stored extension service worker registration (`Default/Service Worker/Database`, `ScriptCache`), so Chrome runs the background from the loaded build instead of whichever build first registered it. Extension storage and Cache Storage are kept.
- Publish with adapter-sdk 0.8.2 and recipe-runner 0.28.2 so consumers share one adapter-sdk and one recipe-runner copy.

## 0.6.5 - 2026-10-09

- A test now pins the web HUD limits that untrusted recipe sources rely on, now that `run` shows the HUD for them: recipe text capped at 180 characters and drawn as text in the closed shadow root, beside the RUN badge and the `step n/m` label. No behavior change.
- Publish with adapter-sdk 0.8.1 and recipe-runner 0.28.1 so consumers share one adapter-sdk and one recipe-runner copy.

## 0.6.4 - 2026-10-09

- Publish with adapter-sdk 0.8.0 and recipe-runner 0.28.0 so consumers share one adapter-sdk and one recipe-runner copy. No code change.

## 0.6.3 - 2026-10-09

- Fix: `launch-browser` stops waiting for its CDP listener once the browser it started has exited (`Chrome launched but did not expose an owned CDP listener on 127.0.0.1:<port>: the browser exited`), or once a process it did not launch holds the port (the same `Refusing to launch on CDP port <port>` refusal the pre-launch check gives, naming that pid). Either must hold for about a second, and a browser started through `open` counts as exited only once it has been seen, or after 5 s. The wait is now 30 s of wall-clock time; before, it was 300 polls: 30 s on an idle host, minutes on a loaded one. After the foreign refusal, once the browser this launch saw start is stopped, the launch markers are cleared, so a rerun on a free port is not refused as quarantined; if that browser was never seen, the markers stay and the refusal names the `rm` that clears them. An exit or a timeout keeps them, as before. A `ps` or `lsof` failure mid-wait now stops the browser before it is reported; if that stop fails too, one error names both failures and the pid to stop, and the markers are kept. Wait progress reports `seconds`, not `attempts`.
- `web-dapp`'s testnet launch probes build their mainnet URLs in node and pass them into the page as JSON strings, so a venue policy's probe `httpPath` or `wsPath` containing a quote reads as blocked or reached instead of failing the launch with a page `SyntaxError`.
- Fix: every process that loads the `web-dapp` venue policy fences its imports at run time. A `module.registerHooks` resolve hook refuses (`ADAPTER_PLUGIN_INVALID`) any import resolved from one of the policy's digested files (static, dynamic, or a `require` created for it) that lands outside them, at load or later while the process runs. Before, the host's source scan was the only check, so a leaf could load an outside file through an aliased `createRequire` (or another import the scan can't see) while the policy and plugin digests stayed unchanged. Loading the policy now needs Node.js 22.15 or later (`engines` says so). It fences imports, not code.
- Publish with adapter-sdk 0.7.2 and recipe-runner 0.27.1 so consumers share one adapter-sdk and one recipe-runner copy.

## 0.6.2 - 2026-10-08

- Fix: `launch-browser` no longer builds its `node -e` CDP request from the port, path or target id. They reach the child as argv, `cdpHttp` takes only an integer port from 1 to 65535 and the paths it uses (`/json/list`, `/json/version`, `/json/close/<id>`), and closing duplicate home tabs skips, with a warning, a target id from `/json/list` that is not a CDP id (letters, digits, `-`). Before, a hostile or substituted local CDP endpoint could run code in that child through a crafted target id. `cdpHttp` and `pruneExtraHomeTabs` are exported for tests. ([#859](https://github.com/deeeed/farmslot/pull/859))
- Publish with adapter-sdk 0.7.1 and recipe-runner 0.27.0 so consumers share one adapter-sdk and one recipe-runner copy.

## 0.6.1 - 2026-10-08

- `web-dapp` refuses a headful launch while the macOS login session is locked (`SESSION_LOCKED`, with the unlock step), before starting, reusing or stopping a browser, as mm-harness does since its #363 (0.6.0 shipped `web-dapp` without it). `macosSessionLocked()`, `parseSessionLocked()`, `SESSION_LOCKED_MESSAGE` and `SESSION_LOCKED_USER_ACTION` are exported.
- Publish with adapter-sdk 0.7.1 and recipe-runner 0.27.0 so consumers share one adapter-sdk and one recipe-runner copy.

## 0.6.0 - 2026-10-08

- Add `web-dapp` (`@farmslot/adapter-web/web-dapp`, an ESM subpath): `createWebDappAdapter({ id, signerModule, cli, hooks })` returns an `@farmslot/adapter-sdk` `PlatformAdapter` for a web app under test whose dev server the slot owns, moved from mm-harness's Web Terminal adapter. It runs a slot browser and wallet host with the injected strict wallet or a host-supplied extension signer, held to the testnet venue of the adapter that extends it. See the adapter-web reference for the signer module, venue policy and hooks.
- Publish with adapter-sdk 0.7.1 and recipe-runner 0.27.0 so consumers share one adapter-sdk and one recipe-runner copy.

## 0.5.0 - 2026-10-08

- `launchBrowser` takes an optional `progress` callback for the caller's stage: starting the browser, waiting for the CDP listener (with the attempt count, about every 5 s), loading the extension over CDP and opening the start window. The `[launch]` log lines are unchanged.
- Publish with adapter-sdk 0.7.0 and recipe-runner 0.26.0 so consumers share one adapter-sdk copy.

## 0.4.1 - 2026-10-07

- `network-observer`: `createExtensionNetworkObserver` takes an optional `extensionId`, the extension to capture. Without it the observer still takes the first extension with a target, which in a branded Chrome can be a component or policy extension listed before the one under test.
- Publish with adapter-sdk 0.6.0 and recipe-runner 0.26.0.

## 0.4.0 - 2026-10-06

- Add `network-observer` (`createExtensionNetworkObserver({ cdpPort, runtimeDir })`) and `performance-observer` (`createExtensionPerformanceBackend({ cdpPort, extensionId, uiPaths, kind, platform, markerPrefix })`), the Extension network and performance observers moved from mm-harness. The network observer attaches to every target of the loaded extension and feeds their Network events to a `@farmslot/recipe-runner/cdp-broker`; it returns an `@farmslot/adapter-sdk` `NetworkCaptureBackend`. The performance observer traces the extension page found at the first of `uiPaths` with exactly one open renderer, through `@farmslot/recipe-runner/runtime/cdp-trace`. Both run on `connectBrowserCdp`; `connectTimeoutMs` and `commandTimeoutMs` default to 10 s. The package now depends on `@farmslot/recipe-runner` and `@farmslot/adapter-sdk`.
- `browser-cdp`: `connectBrowserCdp` clients gain `onEvent(handler)` (every CDP event, as `{ method, params, sessionId? }`; events were dropped before) and `onClose(handler)` (once, when the socket closes; at once on a client that has already closed), each returning an unsubscribe function. `onEvent` on a closed client keeps nothing. Add `asBrowserCdpTarget` and `extensionIdFromCdpTargets`.
- `page-target`: add `selectExtensionTarget(targets, extensionId, { paths })`, the extension UI renderer at the first path with any match, or null when that path has several.
- Publish with adapter-sdk 0.5.1 and recipe-runner 0.26.0.

## 0.3.1 - 2026-10-06

- Browser probes no longer leave Chrome for Testing running when the resolver is stopped mid-probe (a hook timeout, a signal, or the resolver killed outright): the probe browser and its temporary profile are removed.
  - A resolver killed outright cannot clean up; the next probe by the same user stops its browser and removes its profile. `browser-resolver` exports that step as `reapOrphanedProbes(tmp?)`.

## 0.3.0 - 2026-10-05

- Add `dapp`, the web3 layer for a dapp under test, moved from `@deeeed/metamask-harness`'s Web Terminal adapter: the strict EIP-1193 test wallet (`createStrictWallet`), the page script that wraps the app's provider and logs its wallet requests or injects a provider the host answers (`pageScriptSource`, `pageReadyExpression`), the host's side of its bindings (`createWalletRequestBinding`: frame and document attribution, `outside-app-frame` and `unattributed` records, refusals) and the wallet request log (`windowSinceCursor`, `resetWindow`, `evaluateSignatureLog`, `awaitSignatureLog`, `writeLogArtifact`). Product policy is passed in: the typed data to refuse (`refuseTypedData`), the injected wallet's EIP-6963 identity and the log entries and typed-data classes a product forbids. Page bindings are `__farmslotWallet{Log,Request,Resolve}` and the page marker `__farmslotDapp`.
- Add `origin` (`isAppUrl`, `originOf`, `isAppTopFrameContext`, `shortUrl`): exact app-origin checks, moved from the same adapter.

## 0.2.0 - 2026-10-05

- Add `launch-browser` (`launchBrowser`: launch or release one isolated, detached, owned Chromium with an unpacked extension; `homeTabsToClose`) and `slot-title` (stamp the farm slot id into the extension home tab's title), moved from `@deeeed/metamask-harness`. Product knowledge is now passed in: the home page, its default title, the owner-root rule, a lock held for the launch, and the rerun command named in hints. `slot-title`'s `applyPersistentSlotTitle` takes `{ slotId, defaultTitle }`, `buildStampExpression(slotId, defaultTitle)` and `stampHomeTabsViaCdp({ homePage, defaultTitle, ... })` match it, and CDP stamping uses the global `WebSocket` (else `ws`), loaded only when it stamps.
- README: document the `browser-resolver.cjs` command (`resolve`, `load-unpacked`, `open-window`): arguments, output, exit codes and the 120 s bound.

## 0.1.0 - 2026-10-04

- Add the package with the browser process and CDP layer moved from `@deeeed/metamask-harness`, unchanged in behaviour: `browser-resolver` (Chrome for Testing vs branded Chrome, probe cache, `runCli` entry), `browser-cdp` (deadline-bound browser CDP client, CDP-port ownership proof, `Extensions.loadUnpacked`, extension isolation), `chrome-args` (remote-debugging flags, runtime identity nonce, launch quarantine), `extension-id`, `macos-focus`, `playwright-cdp` (LavaMoat-safe page evaluation), `validation-process-ownership` and `validation-launch-supervisor`. Process, on-disk and environment names are Farmslot's: `--farmslot-runtime-nonce=`, `.farmslot-detached-launch-unproven`, `/tmp/farmslot-browser-validation-<uid>`, `~/.cache/farmslot/browser-probe.json`, `farmslot-browser-probe-*`, `FARMSLOT_FOCUS_HOLD`, `FARMSLOT_FOCUS_BROWSER` and `FARMSLOT_VALIDATION_PORT_LEASE`; remediation hints name no product command.
- Add `page-target` (`selectPageTarget`: the page on an origin, preferring one whose URL carries a hash) and `browser-cdp.placeWindow` (move a target's window over CDP; a visible window moves without activating the browser).
- Every module's exports are named bindings Node's CommonJS export detection can read, so ESM named imports work (`import { probeLaunch } from '@farmslot/adapter-web/browser-resolver'`); a package test checks `import()` against `require()` for each export.
