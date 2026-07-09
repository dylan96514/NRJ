import AVFoundation
import XCTest

@testable import AudioCaptureCore

final class WavFileWriterTests: XCTestCase {
    private var tempURL: URL!

    override func setUp() {
        super.setUp()
        tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("wav-test-\(UUID().uuidString).wav")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: tempURL)
        super.tearDown()
    }

    func testHeaderFieldsAndPatchedSizes() throws {
        let writer = try WavFileWriter(url: tempURL)
        let payload = Data([0x01, 0x02, 0x03, 0x04, 0x05, 0x06])
        try writer.append(payload)
        try writer.finish()

        let bytes = try Data(contentsOf: tempURL)
        XCTAssertEqual(bytes.count, 44 + payload.count)
        XCTAssertEqual(String(decoding: bytes[0..<4], as: UTF8.self), "RIFF")
        XCTAssertEqual(String(decoding: bytes[8..<12], as: UTF8.self), "WAVE")
        XCTAssertEqual(String(decoding: bytes[36..<40], as: UTF8.self), "data")
        XCTAssertEqual(readLE32(bytes, at: 4), UInt32(36 + payload.count)) // RIFF size
        XCTAssertEqual(readLE16(bytes, at: 20), 1) // PCM
        XCTAssertEqual(readLE16(bytes, at: 22), 1) // mono
        XCTAssertEqual(readLE32(bytes, at: 24), 16000) // sample rate
        XCTAssertEqual(readLE32(bytes, at: 28), 32000) // byte rate
        XCTAssertEqual(readLE16(bytes, at: 32), 2) // block align
        XCTAssertEqual(readLE16(bytes, at: 34), 16) // bits per sample
        XCTAssertEqual(readLE32(bytes, at: 40), UInt32(payload.count)) // data size
        XCTAssertEqual(bytes[44...], payload)
    }

    func testAVFoundationCanReadItBack() throws {
        // One second of a 440Hz sine at 16kHz, s16le.
        let sampleCount = 16000
        var payload = Data(capacity: sampleCount * 2)
        for i in 0..<sampleCount {
            let sample = Int16(12000 * sin(2 * .pi * 440 * Double(i) / 16000))
            withUnsafeBytes(of: sample.littleEndian) { payload.append(contentsOf: $0) }
        }
        let writer = try WavFileWriter(url: tempURL)
        try writer.append(payload)
        try writer.finish()

        let file = try AVAudioFile(forReading: tempURL)
        XCTAssertEqual(file.fileFormat.sampleRate, 16000)
        XCTAssertEqual(file.fileFormat.channelCount, 1)
        XCTAssertEqual(file.length, AVAudioFramePosition(sampleCount))
    }

    func testMultipleAppendsAccumulate() throws {
        let writer = try WavFileWriter(url: tempURL)
        try writer.append(Data(repeating: 0xAA, count: 100))
        try writer.append(Data(repeating: 0xBB, count: 50))
        try writer.finish()

        let bytes = try Data(contentsOf: tempURL)
        XCTAssertEqual(readLE32(bytes, at: 40), 150)
        XCTAssertEqual(bytes.count, 44 + 150)
    }

    private func readLE32(_ data: Data, at offset: Int) -> UInt32 {
        data.subdata(in: offset..<(offset + 4)).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }.littleEndian
    }

    private func readLE16(_ data: Data, at offset: Int) -> UInt16 {
        data.subdata(in: offset..<(offset + 2)).withUnsafeBytes { $0.loadUnaligned(as: UInt16.self) }.littleEndian
    }
}
