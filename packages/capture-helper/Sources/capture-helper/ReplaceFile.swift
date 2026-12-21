import Darwin
import Foundation

/// Atomically replaces `url` with `data`, staging the bytes beside it.
///
/// `Data.write(options: .atomic)` stages in the per-user temporary directory under
/// /var/folders, ignoring TMPDIR. A caller sandboxed to its own output directory (a blind
/// Farmslot trial) cannot write there and gets NSCocoaErrorDomain 513 for a path it owns.
func replaceFile(at url: URL, with data: Data) throws {
    let directory = url.deletingLastPathComponent().path
    var template = Array("\(directory)/.\(url.lastPathComponent).XXXXXX".utf8CString)
    let fd = template.withUnsafeMutableBufferPointer { mkstemp($0.baseAddress!) }
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    let staged = template.withUnsafeBufferPointer { String(cString: $0.baseAddress!) }
    do {
        // mkstemp creates 0600; keep the mode an ordinary write leaves for the evidence reader.
        _ = fchmod(fd, 0o644)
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
