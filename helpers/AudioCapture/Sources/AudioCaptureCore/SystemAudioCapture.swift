import AVFoundation
import ScreenCaptureKit

/// Captures system-wide audio via ScreenCaptureKit, converts to 16kHz mono s16le,
/// and enqueues 0x02-tagged frames on the (shared) writer.
///
/// SCStream is asked for 16kHz mono, but the downsampler is built lazily from the
/// format of the first buffer that actually arrives — a cheap float32→s16 cast when
/// macOS honors the request, a full resample when it doesn't.
///
/// "Screen & System Audio Recording" permission has no programmatic request API:
/// the first SCShareableContent call surfaces the one-time system dialog, the grant
/// lives in System Settings, usually requires relaunching the host app, and is per
/// host app (a grant for the terminal does not cover the future Electron parent).
/// Denial therefore fails loud here; the permission UX is P0-3's job.
public final class SystemAudioCapture: NSObject, SCStreamDelegate, SCStreamOutput {
    public enum CaptureError: Error {
        case permissionDenied(String)
        case noDisplay
        case startFailed(String)
    }

    private let writer: FrameWriter
    private var stream: SCStream?
    private var downsampler: PcmDownsampler?
    private let sampleQueue = DispatchQueue(label: "system-audio-capture")
    private var stopRequested = false

    /// Called (from SCStream's internal queue) if the stream dies mid-run;
    /// not called for an intentional stop().
    public var onStreamStopped: ((Error) -> Void)?

    public init(writer: FrameWriter) {
        self.writer = writer
    }

    public func start() async throws {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            throw Self.isPermissionDenial(error)
                ? CaptureError.permissionDenied(String(describing: error))
                : CaptureError.startFailed(String(describing: error))
        }
        guard let display = content.displays.first else {
            throw CaptureError.noDisplay
        }
        // Audio capture is system-wide; the display only anchors the filter.
        let filter = SCContentFilter(display: display, excludingWindows: [])

        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true // this helper never emits audio; never loop our own output
        config.sampleRate = Int(PcmDownsampler.outputSampleRate)
        config.channelCount = 1
        // Audio-only intent: no .screen output is attached, and video is shrunk to the
        // minimum so the frames SCStream still produces internally cost ~nothing.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        do {
            try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: sampleQueue)
            try await stream.startCapture()
        } catch {
            throw Self.isPermissionDenial(error)
                ? CaptureError.permissionDenied(String(describing: error))
                : CaptureError.startFailed(String(describing: error))
        }
        self.stream = stream
        Log.info("system audio capture started requested=16000Hz/1ch out=16000Hz mono s16le")
    }

    public func stop() {
        stopRequested = true
        stream?.stopCapture { _ in }
        stream = nil
    }

    // MARK: - SCStreamOutput

    public func stream(
        _ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType
    ) {
        guard type == .audio else { return }
        do {
            guard let pcm = try SampleBufferPcm.pcmBuffer(from: sampleBuffer) else { return }
            // downsampler is only touched on sampleQueue — no lock needed.
            if downsampler == nil {
                downsampler = try PcmDownsampler(inputFormat: pcm.format)
                Log.info("system audio delivering \(Int(pcm.format.sampleRate))Hz/\(pcm.format.channelCount)ch")
            }
            guard let downsampler else { return }
            let payload = try downsampler.convert(pcm)
            if !payload.isEmpty {
                writer.enqueue(channel: .system, payload: payload)
            }
        } catch {
            Log.warn("system frame conversion failed: \(error)")
        }
    }

    // MARK: - SCStreamDelegate

    public func stream(_ stream: SCStream, didStopWithError error: Error) {
        guard !stopRequested else { return }
        onStreamStopped?(error)
    }

    private static func isPermissionDenial(_ error: Error) -> Bool {
        (error as? SCStreamError)?.code == .userDeclined
    }
}
