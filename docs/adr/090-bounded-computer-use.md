# ADR-090: Bounded Computer Use Across Nodes and Projects

**Status:** Accepted (Arthur, 2026-12-31)
**Date:** 2026-12-31
**Relates to:** [ADR-012](012-device-screen-streaming.md), [ADR-035](035-node-support-bundles.md), [ADR-054](054-run-resource-posture.md), [ADR-062](062-recorded-run-evidence.md), [ADR-086](086-retire-runtime-ssh.md), [ADR-088](088-interactive-lead-driven-runs.md)

## Context

Farmslot proves web, iOS and Android changes. It could not press a button in a native Mac app. `cua-driver 0.82.1` (MIT, Cua AI, Inc.) can do that in the background, without taking focus. It has a bounded mode that limits which apps and tools a session may use.

A Mac has one login session, one screen and one focus. Whatever drives it can reach a person's other apps, so the driver needs an owner, limits and a sure way to stop.

## Decision

Computer use is a node capability that a project opts into. The node owns the driver, its process and its teardown. The project owns the list of apps and tools. A run borrows the Mac through a lease, one run at a time.

### Install

`scripts/computer-use/cua-driver.pin.json` names the version, the release URL, the SHA-256 of the archive and of the executable, and the signing team. The pin and its installer travel in the support bundle (ADR-035). The app does not: it is 61 MB, and pruning a bundle would delete an app a person approved in System Settings. It lives at `code/tools/cua-driver/<sha256>/CuaDriver.app` under the node's home. The installer checks both hashes and the signature before the app is moved into place. Farmslot never runs the driver's own updater.

### Machine policy

`computer_use.policy` in `pool/<machine>.json`:

| Policy          | Who may lease the screen                                                  | Longest lease |
| --------------- | ------------------------------------------------------------------------- | ------------- |
| `off` (default) | Nobody                                                                    |               |
| `attended`      | One interactive run at a time, each allowed by a person in Command Center | 5 minutes     |
| `dedicated`     | Any run                                                                   | 15 minutes    |

Approving takes a signed-in person session. A gateway without accounts cannot tell a person from a worker, so nobody can approve there, and an `attended` Mac stays closed. A run may lease a Mac only for the slot it is working in.

### Readiness

`MachineHealth.computerUse` reports the measured driver hash, the two macOS permissions, the audio inputs, the current lease, how the last one ended, and every blocker in words. A Mac is `ready` only when all of these hold:

- the installed driver matches the pin and its signature;
- the driver itself reports Accessibility and Screen Recording permission;
- the screen is unlocked;
- the locked-screen test has passed for this driver and this macOS build.

A person has to run the locked-screen test, because someone has to lock and unlock the Mac. It checks that a read, a click and a key press each work unlocked and are each refused as `screen_locked`. The blocker prints the exact command. A new driver version or macOS build clears the result. The code ships before that test: an untested Mac stays blocked.

### Project profile

```json
{
  "computer_use": {
    "my-app": {
      "allowed_apps": [
        { "bundle_id": "com.example.app" },
        { "executable": "{{repo}}/build/App.app/Contents/MacOS/App" }
      ],
      "allowed_tools": ["launch_app", "list_windows", "get_window_state", "click", "kill_app"],
      "expires_after": "15m",
      "idle_timeout": "2m",
      "preconditions": { "audio_input": true }
    }
  }
}
```

A runtime capability provider names the profile through `node-tool` actions and claims `computer-use`, exclusively, at machine scope. The configuration check refuses anything else, including a keep-warm window. An app named by `executable` is opened through its bundle id, and the lease refuses a different copy of it.

`preconditions.audio_input` is enforced. `microphone` is only reported: macOS does not let the node read another app's grant.

### Recipes

The standard `ui.*` and `app.*` actions work unchanged. `createComputerUseTransport` maps `test_id` to the app's accessibility identifier, and `createMacosAppAdapter` wraps it as a project runtime. The transport reaches the driver through a private socket that the node opens only while a lease is held, and only for recipes that carry the lease's secret. The node writes a new secret to the leased checkout's git directory for each lease, so a recipe left over from an earlier lease is refused. A recipe run outside Farmslot has no lease and is refused.

Each recipe writes `computer-use.json`: the driver and manifest hashes, each action with its element identifier and role, and the focus result. It never holds labels or typed text. `teardown` reads `active`, because the driver stops when the lease is released, after the recipe. The result then appears as `lastStop` in the node's health, with the same lease id.

### Teardown

Stopping means: revoke every session, stop the driver, confirm the process is gone, end only the apps this lease launched, and remove the socket. `revoke --all` alone leaves the driver running.

If the driver dies while an app opens, nobody can say whether the lease or a person opened it. The app stays open, and the Mac stays blocked until someone quits it and presses "Stop computer use".

| Event                                                                     | Who tears down                                                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Recipe or run ends, fails or is cancelled                                 | Lease release                                                                                                            |
| Driver exits, time limit, idle limit, locked screen, another app in front | The node, which reports it so that the next run gets the Mac                                                             |
| Gateway link drops, node service stops                                    | The node                                                                                                                 |
| Node service crashes                                                      | The next node start. macOS owns the driver process, so it outlives the service; the manifest's own limits bound that gap |
| A person presses "Stop computer use"                                      | `computerUse.revoke`, with or without a lease record. Waiting runs lose their place and unused approvals lapse           |

## Safety rules

1. **One named window.** Every input names a window and is delivered in the background. Display access is always off.
2. **Listed apps and tools only.** The driver enforces its manifest. The transport and the node also check each call's arguments, which the manifest cannot limit.
3. **`locked_input` is never sent.** In 0.82.1 it types into a locked Mac even in bounded mode.
4. **Focus stays put.** Another app in front ends the lease and counts as a violation. The node compares macOS's count of focus changes before and after each call, so an app that comes to the front for a moment is caught too.
5. **Telemetry stays off.** The node sets it off and refuses to start the driver if the driver disagrees.

These rules stop mistakes by recipes. They do not contain a hostile worker: a process with a shell on the same account can start its own copy of the driver.

## Consequences

- Each Mac needs a person once, for the two permissions and the locked-screen test, and again for the test after a driver or macOS update.
- A dedicated Mac needs an unlocked login session. That is a physical risk to accept on purpose.
- A plain chat cannot lease a screen, because leases belong to runs.

## Validation

`scripts/runner-validation/computer-use.live.mts` runs a real gateway, node, driver and Calculator, without mocks. `--prove-breaks` sabotages each check in turn and requires the canary to fail at that check. It cannot run the locked-screen test. It proves that an untested Mac is refused, then writes a labelled result inside its own throwaway home.
