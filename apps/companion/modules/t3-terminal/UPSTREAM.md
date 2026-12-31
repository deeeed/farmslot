# Upstream

Copied from [T3 Code](https://github.com/pingdotgg/t3code) `apps/mobile/modules/t3-terminal` at commit
`0bee2e3f2c97c69f42378a0a1f344b17f18e0871`. Copyright (c) 2026 T3 Tools Inc., MIT License (see `LICENSE`).

`libghostty-vt` 1.0.2 (Ghostty revision `573c4a21e02311ae87844af26b6a7a179f82858e`) is MIT too, see
`LICENSE.ghostty` and `THIRD_PARTY_NOTICES.md`.

Not copied: the README, the scripts that build the libraries, the Android unit tests, the C headers and
every binary. To compare with upstream, diff this folder against that commit. Changes in the native
sources carry a `Farmslot:` comment where the reason is not obvious.

## Prebuilt libraries

No `.xcframework`, `.a` or `.so` is in Git. `apps/companion/scripts/install-ghostty-prebuilts.mjs` fetches
them and checks each SHA-256. The podspec, Gradle and the EAS pre-install hook run it, and a mismatch or
a failed download stops the native build. `yarn install` never fetches them.

- iOS: the official `ghostty-vt-1.0.2.xcframework.zip`, without its macOS library. That one has another
  file name, and CocoaPods refuses an XCFramework that mixes names.
- Android: `arm64-v8a` and `armeabi-v7a` from T3 Code at the commit above, plus the C headers in the
  official archive. `x86` and `x86_64` are dropped: an x86 build has no native terminal and keeps the web one.

## Behavior changes

1. **No replies to terminal queries.** Upstream sends libghostty's replies (`WRITE_PTY`) as input. In
   Companion, input goes straight to the agent's pane, so a reply would be typed into it. Neither platform
   sets the callback. iOS does not set the `SIZE` callback either, and the Android feed and resize calls
   return nothing.
2. **A swipe never becomes keys or mouse reports.** Upstream iOS sends arrow keys on the alternate screen
   and wheel reports when the program tracks the mouse. Upstream Android does nothing there. Now both
   scroll the local history, and when it has no rows left that way they emit `onRemoteScroll` with
   `{ rows }`, which Companion sends as its tmux scroll RPC.
3. **`directInput` prop, off by default.** While it is off or `readOnly` is on, a tap opens no keyboard and
   nothing typed or pasted is sent. `autoFocus` also defaults to off. Android closes the keyboard only when
   the terminal itself had it, not the screen's input line.
4. **Accessibility.** The terminal is one element named "Terminal" that reads the visible text. Upstream
   Android used the terminal key as its label.
5. **`readText()`** returns the visible text. Text a program conceals (SGR 8) is left out, here and for
   accessibility and iOS text selection. On Android, blank cells now read as spaces. On iOS, reading
   during a synchronized-output hold no longer refreshes the held frame.
6. **Paste.** `onPaste` also says whether the program asked for bracketed paste. Upstream Android has no
   paste event. Now inserted text that holds a line break or another control character is reported as
   one, and a lone line feed is sent as Enter (CR).
7. **`contractVersion` and `supported` constants.** `index.ts`, which is Farmslot's own, uses the module only
   when both match. On an ABI without the library, Android reports `supported: false` instead of crashing.
8. **`onSurfaceFailure`** fires when libghostty cannot create the terminal. Upstream stays blank.

Outside the module, `src/components/NativeTerminalView.tsx` turns `\n` into `\r\n` on reset. It clears with
escape sequences instead of recreating the terminal, because tmux does not repeat the modes it already set.
