import Darwin
import Foundation

/// Limits where one session may write. `CAPTURE_HELPER_OUTPUT_ROOTS` is a JSON array of absolute
/// directories, read from the caller's environment, so sessions sharing a broker keep their own.
enum OutputRoots {
    static let environmentKey = "CAPTURE_HELPER_OUTPUT_ROOTS"
    static let capability = "output_roots_v1"

    /// The path to write, or an error when it is outside every root. Without the variable the URL is
    /// returned unchanged. With it the result has no symbolic link left in its directory, so the
    /// file written is the file that was checked.
    static func authorize(_ url: URL, environment: [String: String]) throws -> URL {
        guard let raw = environment[environmentKey] else { return url }
        guard let roots = try? JSONDecoder().decode([String].self, from: Data(raw.utf8)),
              roots.allSatisfy({ $0.hasPrefix("/") }) else {
            throw CaptureError.setupFailed("\(environmentKey) must be a JSON array of absolute directories")
        }
        let refused = CaptureError.outputNotAllowed("output path is outside the directories this session may write: \(url.path)")
        guard let path = canonicalPath(url) else { throw refused }
        // A root that does not exist grants nothing.
        let isInside = roots.compactMap(resolved).contains { path.utf8.starts(with: ($0 == "/" ? "/" : $0 + "/").utf8) }
        guard isInside else { throw refused }

        // Writing through a link, or into a file with another name elsewhere, would leave the root.
        var entry = stat()
        if lstat(path, &entry) == 0 {
            let type = entry.st_mode & S_IFMT
            if type == S_IFLNK || (type == S_IFREG && entry.st_nlink > 1) {
                throw CaptureError.outputNotAllowed("output path is a link: \(url.path)")
            }
        }
        return URL(fileURLWithPath: path)
    }

    /// The directory's real path plus the parts that do not exist yet, then the file name.
    private static func canonicalPath(_ url: URL) -> String? {
        let standardized = url.standardizedFileURL
        let name = standardized.lastPathComponent
        guard !name.isEmpty, name != "/", name != "..", name != "." else { return nil }
        var directory = standardized.deletingLastPathComponent()
        var missing: [String] = [name]
        while true {
            if let real = resolved(directory.path) {
                return ([real == "/" ? "" : real] + missing).joined(separator: "/")
            }
            // Only a part that is really absent may be created; a dangling link leads elsewhere.
            var entry = stat()
            guard lstat(directory.path, &entry) != 0, errno == ENOENT, directory.path != "/" else { return nil }
            missing.insert(directory.lastPathComponent, at: 0)
            directory.deleteLastPathComponent()
        }
    }

    private static func resolved(_ path: String) -> String? {
        guard let real = realpath(path, nil) else { return nil }
        defer { free(real) }
        return String(cString: real)
    }
}
