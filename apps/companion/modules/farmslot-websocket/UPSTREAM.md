# Upstream credit

This module is Farmslot's own code, with thanks to [T3 Tools Inc.](https://github.com/pingdotgg) for [T3 Code](https://github.com/pingdotgg/t3code).
We studied T3 Code at commit `fb2aa97b43195fb667b12941aba76c670eb59d5b`, Copyright (c) 2026 T3 Tools Inc., MIT License (see `LICENSE.t3code`).

- **iOS socket.** `ios/FarmslotSocket.swift` was written with T3's `apps/mobile-nitro/Modules/T3Platform/ios/HybridT3WebSocket.swift` as a reference. It follows the same approach: `URLSessionWebSocketTask`, all state on one serial queue, no receive before the upgrade, and a single path that ends the socket. No file is copied, so there is nothing to sync.
- **Android socket.** `FarmslotWebSocketModule.kt` is written against OkHttp and does not come from T3 Code.

Two ideas outside this module also come from T3 Code; no T3 source is used for them:

- **Wire budget.** T3's wire-transfer benchmarks, which fail CI over a byte ceiling, set the bar for `services/gateway/src/server/wire-budget.test.ts`.
- **Short returns.** T3's `AppState` handling, which treats a brief return to the app differently from a long absence, informed keeping the gateway socket open through iOS `inactive`.
