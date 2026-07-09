import Foundation

/// Streams s16le PCM into a WAV file: 44-byte canonical header up front with
/// placeholder sizes, payloads appended as they arrive, sizes patched in
/// `finish()`. A recording killed without `finish()` therefore has broken size
/// fields — acceptable for a debug/fixture tool; players mostly cope anyway.
public final class WavFileWriter {
    public enum WavError: Error {
        case createFailed(String)
    }

    private let handle: FileHandle
    private var dataBytes: UInt32 = 0

    public init(url: URL, sampleRate: UInt32 = 16000, channels: UInt16 = 1) throws {
        guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
            throw WavError.createFailed(url.path)
        }
        handle = try FileHandle(forWritingTo: url)
        try handle.write(contentsOf: Self.header(dataBytes: 0, sampleRate: sampleRate, channels: channels))
    }

    public func append(_ payload: Data) throws {
        try handle.write(contentsOf: payload)
        dataBytes += UInt32(payload.count)
    }

    /// Patches the RIFF and data chunk sizes, then closes the file.
    public func finish() throws {
        try handle.seek(toOffset: 4)
        try handle.write(contentsOf: Self.le32(36 + dataBytes))
        try handle.seek(toOffset: 40)
        try handle.write(contentsOf: Self.le32(dataBytes))
        try handle.close()
    }

    private static func header(dataBytes: UInt32, sampleRate: UInt32, channels: UInt16) -> Data {
        let bitsPerSample: UInt16 = 16
        let blockAlign = channels * bitsPerSample / 8
        let byteRate = sampleRate * UInt32(blockAlign)
        var data = Data(capacity: 44)
        data.append(contentsOf: "RIFF".utf8)
        data.append(le32(36 + dataBytes))
        data.append(contentsOf: "WAVE".utf8)
        data.append(contentsOf: "fmt ".utf8)
        data.append(le32(16)) // fmt chunk size
        data.append(le16(1)) // PCM
        data.append(le16(channels))
        data.append(le32(sampleRate))
        data.append(le32(byteRate))
        data.append(le16(blockAlign))
        data.append(le16(bitsPerSample))
        data.append(contentsOf: "data".utf8)
        data.append(le32(dataBytes))
        return data
    }

    private static func le32(_ value: UInt32) -> Data {
        withUnsafeBytes(of: value.littleEndian) { Data($0) }
    }

    private static func le16(_ value: UInt16) -> Data {
        withUnsafeBytes(of: value.littleEndian) { Data($0) }
    }
}
