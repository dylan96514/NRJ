import XCTest
@testable import AudioCaptureCore

final class FrameCodecTests: XCTestCase {
    func testHeaderIsTagThenLittleEndianLength() {
        let header = FrameCodec.encodeHeader(channel: .mic, payloadLength: 0x0201)
        XCTAssertEqual([UInt8](header), [0x01, 0x01, 0x02, 0x00, 0x00])
    }

    func testFrameAppendsPayloadAfterHeader() {
        let frame = FrameCodec.encodeFrame(channel: .system, payload: Data([0xAA, 0xBB]))
        XCTAssertEqual([UInt8](frame), [0x02, 0x02, 0x00, 0x00, 0x00, 0xAA, 0xBB])
    }

    func testEmptyPayload() {
        let frame = FrameCodec.encodeFrame(channel: .mic, payload: Data())
        XCTAssertEqual([UInt8](frame), [0x01, 0x00, 0x00, 0x00, 0x00])
    }
}
