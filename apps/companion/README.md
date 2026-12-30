# Farmslot

Built by [Arthur Breton](https://siteed.net) as part of the Siteed software factory.

Project page: <https://siteed.net/projects/farmslot-farm> · Privacy policy: <https://siteed.net/farmslot/privacy>

Mobile operator app for the Farmslot fleet — runs on iOS/iPadOS and Android via Expo development builds. Connects to the gateway over WebSocket and renders fleet status, runs, decisions, workers, PRs, terminals, and artifacts.

See [docs/PRD-mobile-companion-canonical.md](../../docs/PRD-mobile-companion-canonical.md) and [docs/ROADMAP.md](../../docs/ROADMAP.md).

Fresh installs do not ship with a gateway profile. Pair from Command Center by
scanning its QR code in Settings, or add a gateway URL manually for local
development.

## Download & install

- **Android APK:** grab `farmslot-companion.apk` from a `companion-v*` release on [GitHub Releases](https://github.com/deeeed/farmslot/releases).
- **Google Play testing:** [opt in](https://play.google.com/apps/testing/net.siteed.farmslot) once your Play email is on the tester list.
- **iOS TestFlight:** invite-only until a public link is enabled; request access via the [install guide](https://farmslot.io/docs/products/mobile-companion#install).

Install and access links live in `apps/docs/src/data/companion-links.js` and its Command Center mirror `apps/command-center/ui/src/components/app-shell/companion-links.ts`; set `COMPANION_TESTFLIGHT_PUBLIC_URL` in both once the TestFlight public link exists.

## Quick start

```bash
yarn install                    # yarn 4 (Berry) — see "Package manager" below
yarn ios                        # build + install + launch with iOS picker/config
yarn ios:device                 # force the iOS physical-device picker/path
yarn android                    # local native build/install + launch on configured Android device
yarn android:device             # force Android picker even if local config remembers a device
yarn launch                     # human picker for iOS / Android / Metro only
yarn start                      # Metro only
```

`yarn typecheck` — TypeScript check, zero-tolerance.
`yarn eas:project` — confirm the local config is linked to the Expo project.

UX catalog recipes:

```bash
FARMSLOT_SLOT_ID=<slot> yarn recipe:run:ux-baseline:ios
FARMSLOT_SLOT_ID=<slot> yarn recipe:run:ux-baseline:android

# Capture one live run and its complete Ready Gate.
FARMSLOT_SLOT_ID=<slot> yarn recipe:run:ux-ready-gate <run-id>
```

The baseline recipe uses native test IDs on both platforms, so it does not trigger
iOS custom-scheme confirmations or stop at the Android Expo launcher. Each run
writes recipe-derived screenshots, a portable review-source manifest, and
`.agent/ux-catalog-current/index.html`. Feedback persists locally and downloads
as JSON. To regenerate a focused board from captures already on disk, use the
capture node ID shown in the catalog index:

```bash
yarn exec farmslot-visual-review build .agent/ux-catalog-current/visual-review-source.json \
  --output .agent/ux-catalog-focused --surface capture-ready-gate
```

When a run's artifacts include `visual-review-source.json`, its Ready Gate shows **Open visual
review**. Companion renders the same source with touch controls (surface navigator, overall notes,
point and area annotations), exports the same `visual-feedback.json` the board opens, and sends the
feedback to the run's worker. Sending is a worker message, not an approval. Replay the touch flow:

```bash
FARMSLOT_SLOT_ID=<slot> PLATFORM=ios yarn recipe:run \
  scripts/agentic/recipe/recipes/companion-visual-review-feedback.recipe.json --param run_id=<run-id>
```

The source must sit in the run's task-dir `artifacts/` outside dot-directories, which the gateway
does not list. When Companion is paired with a gateway other than the slot sandbox, set
`FARMSLOT_GATEWAY` and `FARMSLOT_GATEWAY_PROFILE` so the recipe reads the run back from that gateway.

Workspace installs skip Sherpa's native-binary download. Native Expo prebuild, local `yarn ios` / `yarn android`, and EAS native builds fetch and validate those prebuilts explicitly, before CocoaPods or compilation. A download outage stops that native build, while install, Metro, OTA and quality checks do not invoke the downloader. TinyASR's native library is downloaded by its own podspec and Gradle module during a native build, pinned by checksum.

## Scripts

Use `package.json` commands as stable entrypoints. Helper files under `scripts/`
are grouped by responsibility:

| Directory              | Purpose                                                             |
| ---------------------- | ------------------------------------------------------------------- |
| `scripts/agentic/`     | Farmslot recipe harness, Metro launch, and local device entrypoints |
| `scripts/build/`       | Build-environment setup hooks used by EAS or local builds           |
| `scripts/doctor/`      | Diagnostics and repair checks for generated native projects         |
| `scripts/release/`     | Dry-run-first EAS build, update, and submit orchestration           |
| `scripts/screenshots/` | Store screenshot capture and framing utilities                      |

## Custom Metro port

Every Farmslot-managed React Native app runs Metro on an explicit, slot- or
worktree-owned port. There is no port fallback: Farmslot slots provide `port`
and `metro_port` from `pool/*.json`; the operator worktree provides
`GATEWAY_PORT` and `METRO_PORT` through its ignored `.env.ports`.

### How the port is wired

The custom port is passed to Expo CLI by the local entrypoints:

```json
// package.json
"scripts": {
  "start": "bash scripts/agentic/start.sh",
  "ios": "bash scripts/agentic/run-ios.sh",
  "ios:device": "IOS_DEVICE_PICK=1 DEVICE_MODE=device bash scripts/agentic/run-ios.sh",
  "android": "bash scripts/agentic/run-android.sh",
  "android:device": "ANDROID_DEVICE_PICK=1 bash scripts/agentic/run-android.sh",
  "launch": "bash scripts/agentic/launch.sh"
}
```

`scripts/agentic/start.sh` starts Metro with `--dev-client --port "$METRO_PORT"`.

`scripts/agentic/run-ios.sh` remains the local iOS simulator entrypoint because
simulator builds are cheap and require macOS anyway. It sets `RCT_METRO_PORT`,
isolates the target simulator via `IOS_SIMULATOR`/`SIMULATOR`, and runs Expo with
the matching port.

## Android: EAS dev build only

Android native projects are generated by Expo CNG and gitignored. Local QA
builds use Expo's generated native project workflow. Use:

```bash
yarn android
```

That command runs `expo run:android --port "$METRO_PORT"` against the configured device.
It may generate a local `android/` directory while building; that directory is
ignored and can be deleted. For an explicit local EAS build, use:

```bash
yarn build:android:development
```

## Local device config per worktree

Each worktree can target a different real device or simulator via an ignored
local file:

```bash
cp scripts/agentic/agentic.local.conf.example scripts/agentic/agentic.local.conf
```

`METRO_PORT` is the canonical Expo/RN port variable and is loaded from the
checkout-local `.env.ports` by supported local launch and recipe commands.
Launcher and EAS process variables intentionally override dotenv-flow values;
this lets each isolated checkout select its own gateway credentials and ports.
Remote EAS development config can resolve without local port files.
Because exported values win, a stale `EXPO_PUBLIC_GATEWAY_URL` or
`FARMSLOT_REMOTE_GATEWAY_URL` can shadow the matching dotenv file and point a
new checkout at an old gateway. Unset stale gateway variables before launching
when switching slots or worktrees.

Example for a real Android device on the local Wi-Fi/LAN:

```bash
ADB_SERIAL=YOUR_DEVICE_SERIAL
METRO_CONNECTION=lan
```

Example for an iOS simulator:

```bash
DEVICE_MODE=simulator
IOS_SIMULATOR="iPhone 16 Pro"
METRO_CONNECTION=localhost
```

With `METRO_CONNECTION=auto`, the scripts choose localhost for simulator/emulator
flows and LAN for physical-device flows. With `METRO_CONNECTION=lan`, scripts
auto-detect the Mac's LAN IP, advertise Metro on that host, and derive
`EXPO_PUBLIC_GATEWAY_URL=ws://<LAN-IP>:$GATEWAY_PORT/ws` unless you set it explicitly.
Use LAN when the phone and Mac are on the same network and you want to QA without
relying on USB port reversal.

If no target is configured and a command runs in an interactive terminal,
`yarn ios`, `yarn ios:device`, `yarn android`, and `yarn android:device` use
platform pickers. In non-interactive/Farmslot runs, inject deterministic env such
as `IOS_SIMULATOR`, `IOS_DEVICE_UDID`, or `ADB_SERIAL`.

### Why this works

`expo run:ios --port <N>` does two things in one shot:

1. **Bakes the port into the native binary** by passing `RCT_METRO_PORT=<N>` as an environment variable to `xcodebuild`. React Native reads this at compile time via the `RCT_METRO_PORT` macro and uses it as the default `jsLocation` in `RCTBundleURLProvider`. See `node_modules/@expo/cli/build/src/run/ios/XcodeBuild.js` (`env.RCT_METRO_PORT = port.toString()`).
2. **Starts Metro on the same port** and launches the dev client with the matching deep-link URL (`farmslot-development://expo-development-client/?url=http://<host>:<N>`).

`yarn start` only does step 2 — it just runs Metro. So `yarn start` alone is fine **after** the binary has been built once with `yarn ios` (which baked the port in).

### Symptom: app loads from a different Metro port than expected

This usually means the binary was built without the project script that forwards `--port "$METRO_PORT"`. Common ways this happens:

- Someone ran `npx expo run:ios` directly
- Someone ran `expo run:ios` without forwarding the configured port
- An IDE or AI tool launched the build with its own incantation

**Fix:** rebuild via `yarn ios` or `yarn android` so the native binary and Metro agree on the configured port. Restarting Metro alone will not rebake the native default.

### Don't patch native iOS source for ports

There used to be plugins that patched `AppDelegate.swift`/`AppDelegate.mm` to
override `jsLocation` at runtime. They were:

1. **Looking for the wrong file** (`AppDelegate.swift`) when Expo SDK 52 generates `AppDelegate.mm` — so the patch silently never applied.
2. **Redundant** — `--port` already does the job via `RCT_METRO_PORT`.
3. **Bypassed by direct Expo CLI invocation** — the CLI can start Metro on its default port when the project entrypoint does not forward the configured port.

They've been deleted. **Don't bring iOS source patches back.** If the
configured `--port` stops working, fix `scripts/agentic/run-ios.sh` or package
scripts, not generated files under `ios/`.

### Don't patch generated native source

`android` and `ios` are gitignored generated directories, not source of truth. Keep native configuration in
`app.config.ts`, config plugins, dependencies, and `eas.json`.

If local `android/` or `ios/` directories appear from troubleshooting, they can
be deleted. EAS Build/Expo CNG regenerates native projects from config when
native directories are absent from the project upload.

## Package manager

Yarn 4.5.3 (Berry) with `nodeLinker: node-modules` (Expo and React Native don't support PnP).

```bash
corepack enable                 # one-time
yarn install                    # honors packageManager field in package.json
```

**Don't run `npm install` here.** It will write a `package-lock.json` (gitignored) and silently desync from `yarn.lock`, then `npx expo install` will create more confusion. If you see `package-lock.json` appear, delete it and re-run `yarn install`.

## Architecture

```
@farmslot/protocol (file: dep)          --+
                                         +--> GatewayClient ----> Zustand stores ----> Expo Router screens
gateway (ws://<host>:<gateway-port>/ws) --+
```

- **`src/lib/gateway-client.ts`** — WebSocket client adapted from the web UI. AppState-aware: disconnects on background, reconnects on foreground.
- **`src/lib/connection-liveness*.ts`** — foreground-only authenticated `gateway.ping` probes and the connection health state machine.
- **`src/store/`** — Zustand stores (`connection`, `fleet`, `runs`, `decisions`, `filters`).
- **`src/app/`** — Expo Router file-based routes (tabs + stack).
- **`src/components/`** — Shared cards, viewer, banners.
- **`src/lib/artifact-url.ts`** — Builds gateway artifact HTTP URLs from the WS URL.

The app is **online-only**. There's no offline cache, no pull-to-refresh — every list updates live via WS events (`fleet.updated`, `run.updated`, `slot.changed`, `decision.new`, etc.).

### Real-device LAN and Tailscale checklist

Run this matrix before shipping connection changes. Record pass/fail in the PR;
never infer “healthy” from a WebSocket opening.

- Pair a LAN profile, open Settings, and confirm the active profile name,
  `LAN` kind, healthy state, last successful response, and probe latency.
- Tap **Test connection** and confirm it reports an authenticated
  `gateway.ping` latency. Break the host or credential and confirm the error
  teaches host/network or authentication recovery.
- Confirm profile cards are informational: **Test connection** never switches,
  and **Switch to this** switches only after that exact profile passes an
  authenticated `gateway.ping` check. The active card must say whether it is
  connected.
- Tap **Test all** and confirm every profile reports its own result while the
  active profile remains unchanged.
- Use **Reset saved profiles** to remove stale paired/custom profiles and
  credentials while preserving the launcher-provided Configured Gateway, then
  pair the current Command Center QR again.
- Pair a tailnet profile and disable Wi-Fi/LAN access. Confirm the profile
  becomes healthy over Tailscale, then switch LAN → tailnet → LAN.
- Background the app for at least one normal probe interval. Confirm no probes
  are sent while backgrounded, then foreground it and observe
  connecting/not-proven → healthy (or an honest degraded/disconnected state).
- During profile switches and reconnects, inspect gateway connections and
  confirm only one Companion WebSocket remains.

Execution record (2026-07-27, Pixel 9 Pro XL): automated state-machine,
foreground timer, backoff, and re-prove tests passed. A USB launch using
ADB-reversed Metro `7677` and gateway `7801` reached healthy; the authenticated
`gateway.ping` manual test responded in 225 ms and updated only the tested
profile card. A parallel **Test all** pass kept the active profile unchanged
while reporting separate healthy, authentication, socket, and timeout results.
Live Tailscale switching and background socket inspection were not run.

Implementation note: periodic and manual liveness now use the dedicated
authenticated `gateway.ping` RPC. `gateway.status` was rejected as the heartbeat
because an expired update cache can trigger Git/network freshness work; the ping
path performs no filesystem or external network I/O.

## Variants

All variants use the first-party Siteed namespace and install side by side:

| Variant       | App name           | Bundle/package ID                 | Scheme                    | Icon/accent |
| ------------- | ------------------ | --------------------------------- | ------------------------- | ----------- |
| `development` | `Farmslot Dev`     | `net.siteed.farmslot.development` | `farmslot-development://` | crimson     |
| `preview`     | `Farmslot Preview` | `net.siteed.farmslot.preview`     | `farmslot-preview://`     | amber       |
| `production`  | `Farmslot`         | `net.siteed.farmslot`             | `farmslot://`             | indigo      |

Env files: `.env.development`, `.env.preview`, `.env.production`, `.env.sample`; personal defaults belong in ignored `.env.local` or `.env.<variant>.local` files. Loaded by `dotenv-flow` in `app.config.ts`, validated by Joi. Committed env files intentionally leave gateway URLs blank so distributable builds start unpaired and users add a profile by scanning a Command Center QR code. All variants keep the canonical Expo slug for the linked EAS project, while non-production variants get unique bundle/package IDs and schemes so Android does not show a chooser between dev/preview/prod handlers. Runtime environment identity is intentionally minimal in the UI: non-production builds draw a thin top accent strip, while full variant/bundle/scheme/Metro/update details live in Settings → App Environment. Recipe-driven proof overlays should be supplied by Farmslot runtime/recipe tooling, not by an always-on app HUD.

## Environment

| Var                       | Default                  | Purpose                                                      |
| ------------------------- | ------------------------ | ------------------------------------------------------------ |
| `APP_VARIANT`             | `development`            | Selects bundle id, scheme, name, env file                    |
| `SITEED_BUNDLE_BASE`      | `net.siteed.farmslot`    | Production bundle/package base                               |
| `SITEED_SCHEME_BASE`      | `farmslot`               | Production deep-link scheme base                             |
| `EAS_PROJECT_ID`          | Farmslot Expo project ID | EAS Update URL and `extra.eas.projectId`                     |
| `EXPO_PUBLIC_GATEWAY_URL` | blank                    | Optional local default gateway; blank means QR pairing first |

## EAS Build and Update

The app is linked to the configured EAS project ID
(`5673e87d-de68-4685-9d17-03533e7d63de` in this branch). `app.config.ts` keeps native app metadata in Expo config:

- `updates.url` is `https://u.expo.dev/${EAS_PROJECT_ID}`
- `extra.eas.projectId` is set for EAS services
- `runtimeVersion` is the `package.json` version, so an update reaches every install of that version on its channel and platform. Bump the version whenever a native change needs a new binary.
- `expo-updates` is enabled with embedded-update fallback; publish UI-only fixes with `yarn update:development`, `yarn update:preview`, or `yarn update:production` after validating the matching dev-client/TestFlight/internal build
- the app checks for OTA updates on launch and auto-reloads after downloading a compatible update; Settings includes an OTA status card for manual checks and diagnostics

The EAS scripts invoke `npx --yes eas-cli@18.13.0` so the companion uses the
current compatible CLI even if the globally installed `eas` is older without
hitting Yarn Berry's `npmMinimalAgeGate`. Keep `eas.json`'s `cli.version` in
sync with that script pin when upgrading.

```bash
yarn eas:project
yarn build:android:development
yarn update:development --message "manual test update"
yarn build:ios:development
yarn build:ios:preview
yarn build:ios:production
yarn build:android:preview-apk
yarn release:preview              # dry-run plan
yarn release:preview --execute    # build + update preview
yarn release:production           # dry-run plan
yarn release:production --execute # build + update production
yarn submit:production            # dry-run submit plan
yarn submit:production --execute  # submit latest production builds
```

`preview_apk` uses the same `preview` update channel as the preview iOS/internal
build so a single `yarn update:preview --message "..."` reaches both. Release
wrappers are dry-run by default and require `--execute` before mutating EAS.

`yarn update:production` publishes right away through `release.sh --update-only`. `release.sh` refuses
an update when a native input changed since the `companion-v<version>` tag, or when that tag does not
exist and the run makes no new build. Native inputs are every package Companion's dependencies
resolve to in `yarn.lock`, their patches, the app and EAS config, `deps/`, `modules/`, `plugins/` and
the scripts native builds run. A JavaScript-only package counts too. Bump the version and ship a
native build instead. `yarn update:preview` and `yarn update:development` are not checked.

### Publish an APK GitHub Release

```bash
yarn build:android:production-apk                                              # note the EAS build ID
bash scripts/release/publish-apk-release.sh --build-id <eas-build-id>            # dry-run plan
bash scripts/release/publish-apk-release.sh --build-id <eas-build-id> --execute
yarn build:android:preview-apk
bash scripts/release/publish-apk-release.sh --variant preview --build-id <eas-build-id> --execute
```

The script reads that EAS build (also on dry runs) and refuses it unless it is a finished
`<variant>_apk` Android build with an `.apk` artifact, a version and a commit. The build's
`appVersion` sets the tag (`companion-v<appVersion>`, `-preview` suffix and prerelease for preview)
and its `gitCommitHash` becomes the release target. A tag that already exists at another commit is
refused. The asset is uploaded as `farmslot-companion.apk` (`farmslot-companion-preview.apk` for
preview) through `keys-run GH_TOKEN=GITHUB_TOKEN_DEEEED -- gh release create`.

Do not publish a production update/build/submit without confirming the gateway
URL, app variant, store metadata, and review evidence for the build being shipped.

## Common tasks

| Command                          | What it does                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------- |
| `yarn ios`                       | Native iOS build with the configured Metro port baked in, install via config or picker |
| `yarn ios:device`                | Force the iOS physical-device picker/path                                              |
| `yarn android`                   | Local Android native build/install with the configured Metro port on configured device |
| `yarn android:device`            | Force Android device picker even if local config remembers a device                    |
| `yarn launch`                    | Human picker for iOS / Android / Metro only                                            |
| `yarn start`                     | Metro only on the configured port using local worktree network config                  |
| `yarn build:android:development` | Local EAS Android development build                                                    |
| `yarn typecheck`                 | `tsc --noEmit` — must be clean before commits                                          |
| `yarn lint`                      | ESLint over `src/`                                                                     |
| `yarn eas:project`               | Show the linked Expo/EAS project                                                       |
| `yarn update:*`                  | Publish EAS updates to development, preview, or production channels                    |
| `yarn build:*`                   | Run the matching EAS Build profile                                                     |

## Troubleshooting

**Black screen on launch.** Metro isn't reachable on the port the binary
expects. Check the configured listener with
`bash -c 'source scripts/agentic/agentic.conf && lsof -ti:"$METRO_PORT"'`. If
empty, run `yarn start`. If the slot allocation changed, rebuild with `yarn ios`
or `yarn android` to rebake the configured port.

**`Unable to resolve module ./node_modules/expo-router/entry`.** Stale Metro/Watchman cache after a `yarn install`. Fix:

```bash
REPO_ROOT=$(git rev-parse --show-toplevel)
watchman watch-del "$REPO_ROOT" && watchman watch-project "$REPO_ROOT"
yarn start --clear
```

**Pods rebuild from scratch every time.** Yarn install changed file inodes inside `node_modules`, which Xcode treats as podspec changes. Annoying but cosmetic — incremental builds resume after the first run on a fresh install.
