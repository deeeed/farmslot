import Foundation

func runSnapshot(_ config: Config, session: SessionIO) async throws {
    guard let outputPath = config.outputPath else {
        throw CaptureError.targetRequired("snapshot requires --output PATH")
    }

    let resolved = try await resolveTarget(config)
    let fileManager = FileManager.default
    let outputURL = session.resolveURL(for: outputPath)
    let outputDir = outputURL.deletingLastPathComponent().path
    if !fileManager.fileExists(atPath: outputDir) {
        try fileManager.createDirectory(atPath: outputDir, withIntermediateDirectories: true)
    }

    let screencapture = "/usr/sbin/screencapture"
    guard fileManager.isExecutableFile(atPath: screencapture) else {
        throw CaptureError.dependencyMissing("/usr/sbin/screencapture not found")
    }

    let process = Process()
    process.executableURL = URL(fileURLWithPath: screencapture)
    process.arguments = ["-x", "-l\(resolved.window.windowID)", outputURL.path]
    let stderrPipe = Pipe()
    process.standardError = stderrPipe
    try process.run()

    let terminationStatus: Int32 = await withCheckedContinuation { continuation in
        process.terminationHandler = { proc in
            continuation.resume(returning: proc.terminationStatus)
        }
    }
    let stderrData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
    if !stderrData.isEmpty {
        session.writeStderr(stderrData)
    }

    let size = (try? fileManager.attributesOfItem(atPath: outputURL.path)[.size] as? NSNumber)?.intValue ?? 0
    guard terminationStatus == 0, size > 0 else {
        throw CaptureError.snapshotFailed("snapshot failed with status \(terminationStatus)")
    }

    session.emitJSONObject([
        "type": "snapshot",
        "output": outputPath,
        "bytes": size,
        "selector": resolved.selector,
        "selected": resolved.selectedObject
    ])
}
