import XCTest
@testable import AudioCaptureCore

final class FrameWriterTests: XCTestCase {
    func testWritesWellFormedFramesAndDrainsOnFinish() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(pipe(&fds), 0)

        let writer = FrameWriter(fd: fds[1])
        writer.start()

        let payload = Data(repeating: 0x7F, count: 3200)
        let frameCount = 5 // 5 × 3205 bytes stays well under the 64KB pipe buffer
        for _ in 0..<frameCount {
            writer.enqueue(channel: .mic, payload: payload)
        }
        writer.finish()
        close(fds[1])

        let reader = FileHandle(fileDescriptor: fds[0], closeOnDealloc: true)
        let data = reader.readDataToEndOfFile()

        XCTAssertEqual(data.count, frameCount * (FrameCodec.headerSize + payload.count))
        XCTAssertEqual(data[0], 0x01)
        let length = UInt32(data[1]) | UInt32(data[2]) << 8 | UInt32(data[3]) << 16 | UInt32(data[4]) << 24
        XCTAssertEqual(length, UInt32(payload.count))
        XCTAssertEqual(writer.droppedFrames, 0)
    }

    func testTeeSeesEveryPayloadBeforeFinishReturns() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(pipe(&fds), 0)
        defer { close(fds[0]); close(fds[1]) }

        let writer = FrameWriter(fd: fds[1])
        // Tee runs on the writer thread; finish() must not return until the
        // in-flight frame's tee has completed, so no lock is needed here.
        var teed: [(Channel, Data)] = []
        writer.tee = { channel, payload in teed.append((channel, payload)) }
        writer.start()

        let micPayload = Data(repeating: 0x11, count: 320)
        let systemPayload = Data(repeating: 0x22, count: 320)
        writer.enqueue(channel: .mic, payload: micPayload)
        writer.enqueue(channel: .system, payload: systemPayload)
        writer.finish()

        XCTAssertEqual(teed.count, 2)
        XCTAssertEqual(teed[0].0, .mic)
        XCTAssertEqual(teed[0].1, micPayload)
        XCTAssertEqual(teed[1].0, .system)
        XCTAssertEqual(teed[1].1, systemPayload)
    }

    func testBoundedBacklogDropsOldestInsteadOfGrowing() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(pipe(&fds), 0)
        defer { close(fds[0]); close(fds[1]) }

        // Never started, so nothing drains — enqueue must hit the cap, not grow.
        let writer = FrameWriter(fd: fds[1], maxPendingFrames: 3)
        for _ in 0..<10 {
            writer.enqueue(channel: .mic, payload: Data([0x00, 0x00]))
        }
        XCTAssertEqual(writer.droppedFrames, 7)
    }
}
