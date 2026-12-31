import Foundation

enum CommandMode: String, Codable, Equatable {
    case capture
    case list
    case doctor
    case record
    case resolve
    case snapshot
    case permissions
    case version
    case daemon
    case serve
}

struct Config: Codable {
    var command: CommandMode = .capture
    var initialNames: [String] = []
    var initialAppName: String? = nil
    var initialPid: pid_t? = nil
    var initialWindowId: UInt32? = nil
    var maxFps: Int32 = 15
    var maxSize: Int = 720
    var framed = false
    var json = true
    var legacyJsonLines = false
    var outputPath: String? = nil
    var durationSeconds: Double? = nil
    var ffmpegPath: String? = nil
    var openPermissions = false
    var requestPermissions = false
    var openOutput = false
    var listOnScreenOnly = false
    var listCapturableOnly = false
    var listAll = false
    var socketPath: String? = nil
    var idleTimeoutSeconds: Double? = nil
    var daemonDetached = false
    /// Node-visible framed stream protocol (`--protocol-version`); nil means v1.
    /// Optional so configs from older broker clients still decode.
    var streamProtocolVersion: Int? = nil

    /// `record --crop`; nil means content. Optional so configs from older broker clients still decode.
    var recordCropMode: CropMode? = nil

    var isStreamV2: Bool {
        streamProtocolVersion == StreamProtocol.v2
    }
}

private let defaultRecordMaxFps: Int32 = 30
private let defaultRecordMaxSize = 1440

func parseArgs(_ args: [String] = CommandLine.arguments) -> Config {
    var cfg = Config()
    var sawCommand = false
    var i = 1

    if i < args.count {
        switch args[i] {
        case "capture":
            cfg.command = .capture; sawCommand = true; i += 1
        case "stream":
            cfg.command = .capture; cfg.framed = true; sawCommand = true; i += 1
        case "list", "windows":
            cfg.command = .list; sawCommand = true; i += 1
        case "-l":
            cfg.command = .list
            cfg.json = false
            sawCommand = true
            i += 1
        case "doctor":
            cfg.command = .doctor
            cfg.json = false
            sawCommand = true; i += 1
        case "record":
            cfg.command = .record
            cfg.maxFps = defaultRecordMaxFps
            cfg.maxSize = defaultRecordMaxSize
            sawCommand = true; i += 1
        case "resolve":
            cfg.command = .resolve; sawCommand = true; i += 1
        case "snapshot":
            cfg.command = .snapshot; sawCommand = true; i += 1
        case "permissions":
            cfg.command = .permissions
            cfg.openPermissions = true
            cfg.requestPermissions = true
            sawCommand = true
            i += 1
        case "version":
            cfg.command = .version; sawCommand = true; i += 1
        case "daemon":
            cfg.command = .daemon; sawCommand = true; i += 1
        case "serve":
            return parseServeArgs(args.dropFirst(2))
        case "help":
            exitUsage()
        default:
            break
        }
    }

    while i < args.count {
        switch args[i] {
        case "--window-name", "--name":
            i += 1; guard i < args.count else { exitUsage() }
            cfg.initialNames.append(args[i])
        case "--window-names":
            i += 1; guard i < args.count else { exitUsage() }
            cfg.initialNames += args[i].split(separator: ",").map(String.init)
        case "--app-name", "--app":
            i += 1; guard i < args.count else { exitUsage() }
            cfg.initialAppName = args[i]
        case "--pid":
            i += 1; guard i < args.count, let value = Int32(args[i]) else { exitUsage() }
            cfg.initialPid = value
        case "--window-id":
            i += 1; guard i < args.count, let value = UInt32(args[i]) else { exitUsage() }
            cfg.initialWindowId = value
        case "--max-fps":
            i += 1; guard i < args.count, let value = Int32(args[i]), value >= CaptureLimits.minFps, value <= CaptureLimits.maxFps else { exitUsage() }
            cfg.maxFps = value
        case "--max-size":
            i += 1; guard i < args.count, let value = Int(args[i]), value >= CaptureLimits.minSize, value <= CaptureLimits.maxSize else { exitUsage() }
            cfg.maxSize = value
        case "--crop" where cfg.command == .record:
            i += 1; guard i < args.count, ["content", "window"].contains(args[i]) else { exitUsage() }
            cfg.recordCropMode = args[i] == "window" ? CropMode.none : .content
        case "--output", "-o":
            i += 1; guard i < args.count else { exitUsage() }
            cfg.outputPath = args[i]
        case "--duration":
            i += 1; guard i < args.count, let value = Double(args[i]), value.isFinite, value > 0 else { exitUsage() }
            cfg.durationSeconds = value
        case "--ffmpeg":
            i += 1; guard i < args.count else { exitUsage() }
            cfg.ffmpegPath = args[i]
        case "--socket":
            i += 1; guard i < args.count else { exitUsage() }
            cfg.socketPath = args[i]
        case "--idle-timeout":
            i += 1; guard i < args.count, let value = Double(args[i]), value >= 0 else { exitUsage() }
            cfg.idleTimeoutSeconds = value
        case "--detached":
            cfg.daemonDetached = true
        case "--open":
            cfg.openOutput = true
        case "--on-screen":
            cfg.listOnScreenOnly = true
        case "--capturable":
            cfg.listCapturableOnly = true
        case "--all":
            cfg.listAll = true
            cfg.listOnScreenOnly = false
            cfg.listCapturableOnly = false
        case "--open-permissions":
            cfg.openPermissions = true
        case "--request-permission", "--request-permissions":
            cfg.requestPermissions = true
        case "--status-only":
            cfg.openPermissions = false
            cfg.requestPermissions = false
        case "--framed":
            cfg.framed = true
        case "--protocol-version":
            i += 1; guard i < args.count, let value = Int(args[i]) else { exitUsage() }
            guard StreamProtocol.supportedVersions.contains(value) else {
                exitInvalidArguments(
                    code: "unsupported_protocol_version",
                    message: "unsupported --protocol-version \(args[i]); supported: \(StreamProtocol.supportedVersions.map(String.init).joined(separator: ", "))"
                )
            }
            cfg.streamProtocolVersion = value
        case "--json":
            cfg.json = true
        case "--human", "--text", "-H":
            cfg.json = false
        case "-h" where supportsHumanOutput(cfg.command):
            cfg.json = false
        case "--json-lines", "--jsonl":
            cfg.legacyJsonLines = true
        case "-l":
            cfg.command = .list
            cfg.json = false
        case "--list-windows":
            cfg.command = .list
            cfg.legacyJsonLines = true
            sawCommand = true
        case "--version", "-v":
            cfg.command = .version
        case "--help", "-h":
            exitUsage()
        default:
            writeString("unknown argument: \(args[i])\n", toStderr: true)
            exitUsage()
        }
        i += 1
    }

    if !sawCommand && cfg.command == .capture && cfg.initialWindowId == nil && cfg.initialPid == nil && cfg.initialNames.isEmpty {
        cfg.command = .list
        if args.count == 1 {
            cfg.json = false
        }
    }

    if cfg.isStreamV2 {
        guard cfg.command == .capture && cfg.framed else {
            exitInvalidArguments(code: "invalid_arguments", message: "--protocol-version 2 requires `stream --framed`")
        }
        guard cfg.initialWindowId == nil && cfg.initialPid == nil && cfg.initialNames.isEmpty else {
            exitInvalidArguments(code: "invalid_arguments", message: "--protocol-version 2 adds windows via stdin {\"cmd\":\"add\"}; target flags are not allowed")
        }
    }

    if cfg.command == .list && !cfg.json && !cfg.listAll {
        cfg.listOnScreenOnly = true
        cfg.listCapturableOnly = true
    }

    return cfg
}

private func parseServeArgs(_ args: ArraySlice<String>) -> Config {
    var config = Config()
    config.command = .serve
    var rest = args
    while let argument = rest.popFirst() {
        switch argument {
        case "--socket":
            guard let path = rest.popFirst(), !path.isEmpty else {
                exitInvalidArguments(code: "invalid_arguments", message: "--socket requires a path")
            }
            config.socketPath = path
        case "--help", "-h":
            exitUsage()
        default:
            exitInvalidArguments(code: "invalid_arguments", message: "serve does not accept \(argument); targets are sent as requests")
        }
    }
    return config
}

/// Rejects arguments with a machine-readable stderr error (non-zero exit, unlike `help`).
func exitInvalidArguments(code: String, message: String) -> Never {
    logErrorMessage(code: code, message: message)
    exit(2)
}

func exitUsage() -> Never {
    let usage = """
    capture-helper — macOS window capture for agents and automation

    Usage:
      capture-helper
      capture-helper help
      capture-helper capture [target options] [--max-fps N] [--max-size N]
      capture-helper stream [target options] [--framed]
      capture-helper stream --framed --protocol-version 2
      capture-helper record [target options] --output PATH [--duration seconds]
      capture-helper resolve [target options] [--json]
      capture-helper snapshot [target options] --output PATH
      capture-helper list [--json | --json-lines]
      capture-helper -l
      capture-helper doctor [--json] [--request-permission] [--open-permissions]   (human output by default)
      capture-helper permissions [--status-only | --open-permissions] [--request-permission]
      capture-helper daemon [--socket PATH] [--idle-timeout SECONDS]
      capture-helper serve [--socket PATH]
      capture-helper version

    Legacy usage remains supported:
      capture-helper --window-name <string> > /tmp/capture.h264
      capture-helper --list-windows

    Target options:
      --window-id <id>        Capture exact macOS window id from `list`
      --window-name <string>  Window title substring. Can repeat.
      --name <string>         Alias for --window-name.
      --window-names <a,b>    Comma-separated window title substrings.
      --app-name <string>     Restrict title matching to exact app name.
      --app <string>          Alias for --app-name.
      --pid <int>             Capture largest suitable window owned by PID.

    Capture options:
      --max-fps <int>         Max frame rate (record: 30; stream/capture: 15)
      --max-size <int>        Max dimension (record: 1440; stream/capture: 720)
      --framed                Framed output with stdin commands
      --protocol-version <n>  Framed stream protocol: 1 (default) or 2 (JSON stdin,
                              18-byte headers, per-window config, IDR, crop)

    Record/snapshot options:
      --output, -o <path>     MP4 output path for record, image path for snapshot
      --duration <seconds>    Stop automatically after duration
      --crop <content|window> record: simulator device screen only (default) or whole window
      --ffmpeg <path>         Check an explicit ffmpeg path in doctor output
      --open                  Open the MP4/image after record or snapshot

    List filters:
      --on-screen             Show only currently on-screen windows
      --capturable            Show only likely capturable application windows
      --all                   Include offscreen/system/non-capturable windows

    Permission options:
      --open-permissions      Open the macOS Screen Recording permission pane
      --request-permission    Ask macOS to prompt for Screen Recording when possible
      --status-only           Only report permission state; do not request/open

    Output options:
      --json                  Machine-readable JSON output
      --human, --text, -H     Human-readable output (doctor default)
      -h                      Human output after list/doctor/permissions/version; help otherwise
      -l                      Shortcut for `list --human`
      --json-lines, --jsonl   JSON-lines output for list

    Framed stream stdin commands:
      +name <substring>       Add window by title substring
      +match <app>\t<title>   Add window by app name + title substring
      +pid <int>              Add largest window owned by PID
      +id <int>               Add exact window id
      -<index>                Remove window at index

    Framed stream v2 stdin (one JSON object per line, see docs/protocol.md):
      {"cmd":"add","targetId":..,"generation":..,"fps":..,"size":..,"bitrate":..,"cropMode":..,"select":{..}}
      {"cmd":"reconfigure"|"idr"|"remove","index":..,"generation":..}
      {"cmd":"quit"}

    Serve stdin (one JSON object per line, see docs/protocol.md):
      {"id":1,"op":"list","params":{"onScreen":true}}
      {"id":2,"op":"resolve","params":{"windowId":123}}
      {"id":3,"op":"snapshot","params":{"windowId":123,"output":"/abs/shot.png"}}

    Framed record stdin commands:
      snapshot <path>          Write a PNG from the active recording stream
      stop                     Finalize the MP4 and exit
    """
    writeString(usage, toStderr: true)
    exit(0)
}

func supportsHumanOutput(_ command: CommandMode) -> Bool {
    switch command {
    case .list, .doctor, .permissions, .version:
        return true
    case .capture, .record, .resolve, .snapshot, .daemon, .serve:
        return false
    }
}
