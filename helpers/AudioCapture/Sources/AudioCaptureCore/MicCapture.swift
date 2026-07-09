import AVFoundation

/// Captures the default input device via AVAudioEngine, converts to 16kHz mono
/// s16le, and enqueues 0x01-tagged frames on the writer (~100ms per frame).
///
/// The tap runs at the device's native format — AVAudioEngine input taps reject
/// arbitrary formats on many devices — and conversion happens explicitly via
/// PcmDownsampler on the tap thread (cheap at this bitrate); the blocking stdout
/// write stays on the FrameWriter thread.
public final class MicCapture {
    public enum CaptureError: Error {
        case noInputDevice
        case engineStartFailed(String)
    }

    private let engine = AVAudioEngine()
    private let writer: FrameWriter

    public init(writer: FrameWriter) {
        self.writer = writer
    }

    public func start() throws {
        let input = engine.inputNode
        let nativeFormat = input.outputFormat(forBus: 0)
        guard nativeFormat.sampleRate > 0, nativeFormat.channelCount > 0 else {
            throw CaptureError.noInputDevice
        }
        let downsampler = try PcmDownsampler(inputFormat: nativeFormat)

        let framesPer100ms = AVAudioFrameCount(nativeFormat.sampleRate / 10)
        input.installTap(onBus: 0, bufferSize: framesPer100ms, format: nativeFormat) { [writer] buffer, _ in
            do {
                let payload = try downsampler.convert(buffer)
                if !payload.isEmpty {
                    writer.enqueue(channel: .mic, payload: payload)
                }
            } catch {
                Log.warn("mic frame conversion failed: \(error)")
            }
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            throw CaptureError.engineStartFailed(String(describing: error))
        }
        Log.info("mic capture started native=\(Int(nativeFormat.sampleRate))Hz/\(nativeFormat.channelCount)ch out=16000Hz mono s16le frame~100ms")
    }

    public func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}
