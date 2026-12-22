import AppKit
import CoreGraphics
import Darwin
import Foundation

_ = CGMainDisplayID()

func executeCommand(_ config: Config, session: SessionIO) async -> Int32 {
    #if DEBUG
    if let rawStall = session.environment["CAPTURE_HELPER_TEST_STALL_COMMAND_SECONDS"],
       let stallSeconds = Double(rawStall),
       stallSeconds.isFinite,
       stallSeconds > 0 {
        // Test hook: simulate a non-cancellable hung OS call (such as SCShareableContent
        // hanging without WindowServer access) to verify disconnect cleanup and idle exit.
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + stallSeconds) {
                continuation.resume()
            }
        }
    }
    #endif

    switch config.command {
    case .version:
        printVersion(json: config.json, session: session)
        return 0
    case .doctor:
        return await runDoctor(config, session: session)
    case .permissions:
        return runPermissions(config, session: session)
    case .list:
        do {
            try await listAllWindows(config: config, session: session)
            return 0
        } catch {
            session.logError(error)
            return 1
        }
    case .resolve:
        do {
            try await printResolvedTarget(config, session: session)
            return 0
        } catch {
            session.logError(error)
            return 1
        }
    case .snapshot:
        do {
            try await runSnapshot(config, session: session)
            if config.openOutput, let outputPath = config.outputPath {
                _ = openFile(path: session.resolveURL(for: outputPath).path, session: session)
            }
            return 0
        } catch {
            session.logError(error)
            return 1
        }
    case .record:
        do {
            return try await runRecord(config, session: session)
        } catch {
            session.logError(error)
            return 1
        }
    case .capture:
        return await runCapture(config, session: session)
    case .serve:
        return await runServe(session: session)
    case .daemon:
        session.logErrorMessage(code: "setup_failed", message: "daemon cannot be invoked as a broker session")
        return 1
    }
}

func runDirect(_ config: Config) -> Never {
    signal(SIGPIPE, SIG_IGN)
    // Doctor reports lock contention as a required window-enumeration failure.
    if config.command != .doctor {
        do {
            try CaptureAccess.acquire(marker: CaptureAccess.directMarker(command: config.command))
        } catch {
            logError(error)
            exit(1)
        }
    }

    let session = SessionIO.direct(config: config)
    session.installDirectSignalHandlers()

    let needsStdin = config.framed && (
        config.command == .capture || (config.command == .record && config.durationSeconds == nil)
    )
    if needsStdin {
        session.startDirectStdinPump()
    }

    Task {
        let code = await executeCommand(config, session: session)
        exit(code)
    }
    dispatchMain()
}

let config = parseArgs()
setbuf(stdout, nil)

switch config.command {
case .version:
    printVersion(json: config.json)
    exit(0)
case .permissions:
    runPermissionsCommand(config)
case .daemon:
    runBrokerDaemon(config)
case .serve:
    runServeClient(config)
default:
    if BrokerConfig.brokerDisabled() {
        runDirect(config)
    } else {
        runBrokerClient(config)
    }
}
