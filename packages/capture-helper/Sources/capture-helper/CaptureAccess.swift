import Darwin
import Foundation

enum CaptureLockState: Equatable {
    case free
    case heldByBroker(socketPath: String?)
    case heldByOther
}

/// replayd identifies unbundled clients by executable path. A second process
/// exiting can therefore stop the first process's streams. Keep ScreenCaptureKit
/// owned by a single process per login user on the host (either the single-owner
/// broker daemon or a direct/legacy process).
enum CaptureAccess {
    private static let lock = NSLock()
    private static var descriptor: Int32 = -1
    /// False when only a shared hold was possible: the lock carries no marker of ours.
    private static var ownsMarker = false

    static func lockPath(environment: [String: String] = ProcessInfo.processInfo.environment) -> String {
        // Use a host path, not TMPDIR: GUI and SSH launchers can have different
        // temporary directories. replayd clients belong to the login user.
        environment["CAPTURE_HELPER_TEST_ACCESS_PATH"]
            ?? "/tmp/capture-helper-\(getuid()).lock"
    }

    static func brokerMarker(
        pid: Int32 = getpid(),
        startedAtUnixSeconds: Int64 = Int64(Date().timeIntervalSince1970),
        socketPath: String
    ) -> String {
        "broker pid=\(pid) started=\(startedAtUnixSeconds) socket=\(socketPath)\n"
    }

    static func directMarker(
        pid: Int32 = getpid(),
        command: CommandMode,
        startedAtUnixSeconds: Int64 = Int64(Date().timeIntervalSince1970)
    ) -> String {
        "direct pid=\(pid) command=\(command.rawValue) started=\(startedAtUnixSeconds)\n"
    }

    static func acquire(
        marker: String? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) throws {
        lock.lock()
        defer { lock.unlock() }
        if descriptor >= 0 { return }
        let path = lockPath(environment: environment)
        var fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        let writable = fd >= 0
        if fd < 0 && errno == EPERM {
            // A sandbox may admit only reading the host lock (a blind Farmslot trial): flock on a
            // read-only descriptor still excludes every other owner; the lock then names no holder.
            fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        }
        guard fd >= 0 else {
            throw CaptureError.setupFailed("cannot open capture access lock: \(String(cString: strerror(errno)))")
        }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            let failure = errno
            close(fd)
            if failure == EWOULDBLOCK {
                throw CaptureError.captureBusy("another capture-helper command is using ScreenCaptureKit on this host; wait for it to finish")
            }
            throw CaptureError.setupFailed("cannot acquire capture access lock: \(String(cString: strerror(failure)))")
        }
        if writable {
            _ = ftruncate(fd, 0)
            _ = lseek(fd, 0, SEEK_SET)
            if let marker {
                _ = writeAllFD(fd, data: Data(marker.utf8))
            }
        }
        ownsMarker = writable
        // Never unlink the file: a new inode would allow a second owner.
        // The kernel releases the lock on process exit, including crashes.
        descriptor = fd
    }

    static func release() {
        lock.lock()
        defer { lock.unlock() }
        guard descriptor >= 0 else { return }
        if ownsMarker { _ = ftruncate(descriptor, 0) }
        close(descriptor)
        descriptor = -1
    }

    static func probeLockState(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> CaptureLockState {
        let path = lockPath(environment: environment)
        let fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else {
            return .free
        }
        defer { close(fd) }

        if flock(fd, LOCK_SH | LOCK_NB) == 0 {
            _ = flock(fd, LOCK_UN)
            return .free
        }
        guard errno == EWOULDBLOCK else {
            return .free
        }

        var buffer = [UInt8](repeating: 0, count: 1024)
        let count = Darwin.read(fd, &buffer, buffer.count)
        if count > 0, let text = String(bytes: buffer.prefix(count), encoding: .utf8) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("broker ") {
                if let range = trimmed.range(of: "socket=") {
                    let socket = String(trimmed[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                    return .heldByBroker(socketPath: socket.isEmpty ? nil : socket)
                }
                return .heldByBroker(socketPath: nil)
            }
        }
        return .heldByOther
    }
}
