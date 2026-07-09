import Foundation

/// Serializes frames to a file descriptor from a dedicated thread so the realtime
/// audio callback never blocks on a slow reader. The pending queue is bounded:
/// if the reader stalls, the oldest frames are dropped (and counted) rather than
/// letting memory grow without limit.
public final class FrameWriter {
    public enum WriteError: Error {
        case brokenPipe
        case posix(Int32)
    }

    private let fd: Int32
    private let maxPendingFrames: Int
    private let condition = NSCondition()
    private var pending: [(channel: Channel, payload: Data)] = []
    private var inFlight = false
    private var finished = false
    private var failed = false
    public private(set) var droppedFrames = 0

    /// Called (on the writer thread) if a write fails terminally, e.g. the reader died.
    public var onFailure: ((WriteError) -> Void)?

    /// Called (on the writer thread) with each payload after its frame is flushed;
    /// --to-wav hangs the WAV mirror here. Dropped frames skip the tee too, so the
    /// WAV stays in sync with what the stream consumer saw.
    public var tee: ((Channel, Data) -> Void)?

    /// 256 frames at ~100ms each ≈ 25s of backlog before dropping — a reader that
    /// far behind is effectively gone.
    public init(fd: Int32 = STDOUT_FILENO, maxPendingFrames: Int = 256) {
        self.fd = fd
        self.maxPendingFrames = maxPendingFrames
    }

    public func start() {
        let thread = Thread { [weak self] in self?.drainLoop() }
        thread.name = "frame-writer"
        thread.start()
    }

    public func enqueue(channel: Channel, payload: Data) {
        condition.lock()
        defer { condition.unlock() }
        if finished || failed { return }
        if pending.count >= maxPendingFrames {
            pending.removeFirst()
            droppedFrames += 1
            if droppedFrames == 1 || droppedFrames % 100 == 0 {
                Log.warn("writer backlog full; dropped \(droppedFrames) frame(s) so far")
            }
        }
        pending.append((channel, payload))
        condition.signal()
    }

    /// Blocks until every pending frame is flushed (including the one the drain
    /// loop already popped — it counts as in-flight until its write and tee have
    /// completed), then stops the writer thread. Call on shutdown so the tail of
    /// the recording is never lost.
    public func finish() {
        condition.lock()
        finished = true
        condition.broadcast()
        while (!pending.isEmpty || inFlight) && !failed {
            condition.wait()
        }
        condition.unlock()
    }

    private func drainLoop() {
        while true {
            condition.lock()
            while pending.isEmpty && !finished {
                condition.wait()
            }
            if pending.isEmpty {
                condition.unlock()
                return
            }
            let (channel, payload) = pending.removeFirst()
            inFlight = true
            condition.unlock()

            do {
                try writeFully(FrameCodec.encodeFrame(channel: channel, payload: payload))
                tee?(channel, payload)
            } catch let error as WriteError {
                condition.lock()
                failed = true
                inFlight = false
                pending.removeAll()
                condition.broadcast()
                condition.unlock()
                onFailure?(error)
                return
            } catch {
                return
            }

            condition.lock()
            inFlight = false
            if pending.isEmpty { condition.broadcast() }
            condition.unlock()
        }
    }

    /// write(2) may write fewer bytes than asked; loop until the frame is fully
    /// flushed — a half-written frame would desync the stream permanently.
    private func writeFully(_ data: Data) throws {
        try data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard let base = raw.baseAddress else { return }
            var offset = 0
            while offset < raw.count {
                let n = write(fd, base.advanced(by: offset), raw.count - offset)
                if n < 0 {
                    if errno == EINTR { continue }
                    throw errno == EPIPE ? WriteError.brokenPipe : WriteError.posix(errno)
                }
                offset += n
            }
        }
    }
}
