# Troubleshooting

## `Code=-3801 "The user declined TCCs for application, window, display capture"`

This means macOS Screen Recording permission is denied for the app that launched `capture-helper`.

Open the permission pane:

```bash
capture-helper doctor --request-permission --open-permissions
```

Then grant permission based on how the helper is launched:

- Desktop UI or agent host: enable that app, not Terminal. If Terminal passes `doctor` but the UI still fails, the UI app needs its own Screen Recording grant.
- Local shell: enable Terminal, iTerm, Codex, or whichever app owns the shell.
- SSH shell: enable `/usr/libexec/sshd-keygen-wrapper`.

If macOS is stuck on a previous denial, reset the Screen Recording decision and try again:

```bash
tccutil reset ScreenCapture
capture-helper doctor --request-permission --open-permissions
```

After changing the permission, restart the launching app or SSH session and run:

```bash
capture-helper doctor --json
capture-helper list
```

## Simulator streams uncropped with `untrustedReason: "accessibility_not_trusted"`

The Simulator content crop reads the window's Accessibility tree, and macOS has not granted Accessibility to the program that launched `capture-helper`. Recording, snapshots and whole-window streams are unaffected, so `doctor` reports this as a warning and still exits 0.

1. Open System Settings > Privacy & Security > Accessibility.
2. Enable the app that launches `capture-helper`. For a launchd service, add the binary its process runs, such as `node`. That is not always the first `ProgramArguments` entry, which can be an `env` or shell wrapper: `ps -o comm= -p <service pid>` prints the right one.
3. If it is already listed, remove it and add it again. An updated binary loses its grant.
4. Restart that app or service and run `capture-helper doctor --json` from it. A doctor run from Terminal reports Terminal's grant, not the service's.
