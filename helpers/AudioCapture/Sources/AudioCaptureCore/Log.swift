import Foundation

/// stdout is the PCM data plane; ALL diagnostics go to stderr.
/// Error lines are structured (`ERR <code>: <detail>`) so the Electron parent can grep them.
public enum Log {
    public static func info(_ message: String) { emit("INFO \(message)") }
    public static func warn(_ message: String) { emit("WARN \(message)") }
    public static func error(code: String, _ detail: String) { emit("ERR \(code): \(detail)") }

    private static func emit(_ line: String) {
        FileHandle.standardError.write(Data((line + "\n").utf8))
    }
}
