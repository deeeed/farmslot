import Foundation
import ScreenCaptureKit

func runCapture(_ config: Config, session: SessionIO) async -> Int32 {
    final class CaptureCompletion: @unchecked Sendable {
        private let lock = NSLock()
        private var finished = false
        private var exitCode: Int32?
        private var continuation: CheckedContinuation<Int32, Never>?
        private var durationTimer: DispatchSourceTimer?
        private var stdinTask: Task<Void, Never>?

        func attach(durationTimer: DispatchSourceTimer?, stdinTask: Task<Void, Never>?) {
            lock.lock()
            if finished {
                lock.unlock()
                durationTimer?.cancel()
                stdinTask?.cancel()
                return
            }
            self.durationTimer = durationTimer
            self.stdinTask = stdinTask
            lock.unlock()
        }

        func complete(with code: Int32, beforeResume: (() -> Void)? = nil) -> Bool {
            lock.lock()
            if finished {
                lock.unlock()
                return false
            }
            finished = true
            exitCode = code
            let timer = durationTimer
            let task = stdinTask
            let cont = continuation
            durationTimer = nil
            stdinTask = nil
            continuation = nil
            lock.unlock()

            timer?.cancel()
            task?.cancel()
            beforeResume?()
            cont?.resume(returning: code)
            return true
        }

        func wait() async -> Int32 {
            await withCheckedContinuation { cont in
                lock.lock()
                if let code = exitCode {
                    lock.unlock()
                    cont.resume(returning: code)
                    return
                }
                continuation = cont
                lock.unlock()
            }
        }
    }

    if config.isStreamV2 {
        session.emitJSONLine(StreamProtocol.helloObject(), toStderr: true)
    }
    let completion = CaptureCompletion()
    defer { session.finishStdin() }
    let controller = CaptureController(config: config, session: session) { code in
        _ = completion.complete(with: code)
    }

    session.onCancel {
        _ = completion.complete(with: 0) {
            session.log("info", "shutting down")
            controller.removeAllWindows()
        }
    }

    do {
        try await addInitialCaptures(config, controller: controller, session: session)
    } catch {
        _ = completion.complete(with: 1) {
            session.logError(error)
            controller.removeAllWindows()
        }
        return await completion.wait()
    }

    if !config.framed && controller.activeWindowCount == 0 {
        _ = completion.complete(with: 1) {
            session.logError(CaptureError.targetRequired("--window-id, --window-name, or --pid is required in non-framed mode"))
            controller.removeAllWindows()
        }
        return await completion.wait()
    }

    var durationTimer: DispatchSourceTimer? = nil
    if let duration = config.durationSeconds {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
        timer.schedule(deadline: .now() + duration)
        timer.setEventHandler {
            _ = completion.complete(with: 0) {
                session.log("info", "shutting down")
                controller.removeAllWindows()
            }
        }
        durationTimer = timer
        timer.resume()
    }

    var stdinTask: Task<Void, Never>? = nil
    if config.framed {
        stdinTask = Task {
            while let line = await session.nextStdinLine() {
                if Task.isCancelled { return }
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                let shouldQuit = config.isStreamV2
                    ? handleStreamCommandV2(trimmed, controller: controller, session: session)
                    : await handleStreamCommand(trimmed, controller: controller, session: session)
                if shouldQuit {
                    _ = completion.complete(with: 0) {
                        session.log("info", "shutting down")
                        controller.removeAllWindows()
                    }
                    return
                }
            }
            if !Task.isCancelled {
                _ = completion.complete(with: 0) {
                    session.log("info", "stdin closed, shutting down")
                    controller.removeAllWindows()
                }
            }
        }
    }

    completion.attach(durationTimer: durationTimer, stdinTask: stdinTask)
    return await completion.wait()
}

private func addInitialCaptures(_ config: Config, controller: CaptureController, session: SessionIO) async throws {
    // v2 sessions add every window through `{"cmd":"add"}` stdin lines.
    if config.isStreamV2 { return }
    if let frames = simulatedInterruptFrameCount(environment: session.environment) {
        let slot = try controller.addSimulatedWindowCapture(frames: frames)
        session.logEvent(
            ("type", "added"),
            ("index", Int(slot.index)),
            ("name", slot.name),
            ("width", slot.outWidth),
            ("height", slot.outHeight)
        )
        return
    }

    if let windowId = config.initialWindowId {
        let window = try await findWindowById(windowId)
        let name = window.title ?? "id:\(windowId)"
        let slot = try await controller.addWindowCapture(name: name, window: window)
        session.logEvent(
            ("type", "added"),
            ("index", Int(slot.index)),
            ("name", name),
            ("width", slot.outWidth),
            ("height", slot.outHeight),
            ("windowId", Int(windowId))
        )
    }

    for name in config.initialNames {
        let window = try await findWindowByName(name, appName: config.initialAppName)
        let slot = try await controller.addWindowCapture(name: name, window: window)
        session.logEvent(
            ("type", "added"),
            ("index", Int(slot.index)),
            ("name", name),
            ("width", slot.outWidth),
            ("height", slot.outHeight)
        )
    }

    if let pid = config.initialPid {
        let window = try await findWindowByPid(pid)
        let name = window.title ?? "pid:\(pid)"
        let slot = try await controller.addWindowCapture(name: name, window: window)
        session.logEvent(
            ("type", "added"),
            ("index", Int(slot.index)),
            ("name", name),
            ("width", slot.outWidth),
            ("height", slot.outHeight),
            ("pid", Int(pid))
        )
    }
}

/// Returns true when the command asks to quit the framed capture session.
private func handleStreamCommand(_ command: String, controller: CaptureController, session: SessionIO) async -> Bool {
    if command == "q" || command == "quit" {
        return true
    } else if command.hasPrefix("+name ") {
        let name = String(command.dropFirst(6))
        await addWindowFromCommand(name: name, controller: controller, session: session) {
            try await findWindowByName(name)
        }
    } else if command.hasPrefix("+match ") {
        let payload = String(command.dropFirst(7))
        let parts = payload.split(separator: "\t", maxSplits: 1).map(String.init)
        guard parts.count == 2 else {
            session.logEvent(("type", "add_failed"), ("name", payload), ("error", "expected +match <app>\\t<title>"))
            return false
        }
        let appName = parts[0]
        let title = parts[1]
        await addWindowFromCommand(name: "\(appName):\(title)", controller: controller, session: session) {
            try await findWindowByName(title, appName: appName)
        }
    } else if command.hasPrefix("+pid ") {
        let pidString = String(command.dropFirst(5))
        guard let pid = Int32(pidString) else {
            session.logEvent(("type", "add_failed"), ("name", "pid:\(pidString)"), ("error", "invalid PID"))
            return false
        }
        await addWindowFromCommand(name: "pid:\(pid)", controller: controller, session: session) {
            try await findWindowByPid(pid)
        }
    } else if command.hasPrefix("+id ") {
        let idString = String(command.dropFirst(4))
        guard let id = UInt32(idString) else {
            session.logEvent(("type", "add_failed"), ("name", "id:\(idString)"), ("error", "invalid window id"))
            return false
        }
        await addWindowFromCommand(name: "id:\(id)", controller: controller, session: session) {
            try await findWindowById(id)
        }
    } else if command.hasPrefix("-") {
        let indexString = String(command.dropFirst(1))
        guard let index = Int(indexString) else {
            session.logErrorMessage(code: "invalid_index", message: "invalid index: \(indexString)")
            return false
        }
        guard controller.removeWindowCapture(index: index) else {
            session.logErrorMessage(code: "window_slot_not_found", message: "no window at index \(index)", context: ["index": index])
            return false
        }
        session.logEvent(("type", "removed"), ("index", index))
    } else {
        session.logErrorMessage(code: "unknown_command", message: "unknown command: \(command)")
    }
    return false
}

private func addWindowFromCommand(
    name: String,
    controller: CaptureController,
    session: SessionIO,
    resolver: () async throws -> SCWindow
) async {
    do {
        let window = try await resolver()
        let resolvedName = window.title ?? name
        let slot = try await controller.addWindowCapture(name: resolvedName, window: window)
        session.logEvent(
            ("type", "added"),
            ("index", Int(slot.index)),
            ("name", slot.name),
            ("width", slot.outWidth),
            ("height", slot.outHeight)
        )
    } catch {
        session.logEvent(("type", "add_failed"), ("name", name), ("error", "\(error)"))
    }
}
