import Darwin
import Foundation

/// Atomically replaces `url` with `data`, staging the bytes beside it.
///
/// `Data.write(options: .atomic)` stages in the per-user temporary directory under
/// /var/folders, ignoring TMPDIR. A caller sandboxed to its own output directory (a blind
/// Farmslot trial) cannot write there and gets NSCocoaErrorDomain 513 for a path it owns.
func replaceFile(at url: URL, with data: Data) throws {
    // A fixed-length name: any destination name the filesystem accepts can be staged.
    let staged = url.deletingLastPathComponent()
        .appendingPathComponent(".capture-helper-\(UUID().uuidString)").path
    // Mode 0666 under the caller's umask, as an ordinary write creates the file.
    let fd = open(staged, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o666)
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    do {
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: data)
        try handle.close()
        guard rename(staged, url.path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    } catch {
        unlink(staged)
        throw error
    }
}
