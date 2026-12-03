import Foundation

private let stdoutWriteQueue = DispatchQueue(label: "stdout-writer")

func writeStdout(_ data: Data) {
    stdoutWriteQueue.sync {
        _ = writeAllFD(STDOUT_FILENO, data: data)
    }
}
