import AudioCaptureCore
import Foundation

// audio-capture: dumb capture helper — capture, frame, write. No business logic.
// Framed PCM (16kHz mono s16le) goes to stdout; all diagnostics go to stderr.
// Two producers, one writer thread: mic (0x01) via AVAudioEngine, system audio
// (0x02) via ScreenCaptureKit. Either channel failing to start is fatal — the
// Electron parent owns permission UX and retry policy (P0-3).

// A dead reader must surface as an EPIPE write error we can report, not a silent kill.
signal(SIGPIPE, SIG_IGN)

let writer = FrameWriter()
writer.onFailure = { error in
    switch error {
    case .brokenPipe:
        Log.error(code: "stdout_closed", "reader closed the pipe; exiting")
    case .posix(let code):
        Log.error(code: "stdout_write_failed", "errno=\(code)")
    }
    exit(1)
}
writer.start()

let capture = MicCapture(writer: writer)
do {
    try capture.start()
} catch {
    Log.error(code: "mic_start_failed", "\(error)")
    exit(1)
}

let systemCapture = SystemAudioCapture(writer: writer)
systemCapture.onStreamStopped = { error in
    Log.error(code: "system_capture_stopped", "stream died mid-run: \(error)")
    exit(1)
}
Task {
    do {
        try await systemCapture.start()
    } catch SystemAudioCapture.CaptureError.permissionDenied(let detail) {
        Log.error(
            code: "system_capture_permission",
            "Screen & System Audio Recording not granted for this host app "
                + "(System Settings → Privacy & Security → Screen & System Audio Recording; "
                + "grant is per host app and needs a host relaunch): \(detail)"
        )
        exit(1)
    } catch {
        Log.error(code: "system_capture_start_failed", "\(error)")
        exit(1)
    }
}

func installShutdownHandler(_ signalNumber: Int32) -> DispatchSourceSignal {
    signal(signalNumber, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .main)
    source.setEventHandler {
        Log.info("shutting down, flushing pending frames")
        capture.stop()
        systemCapture.stop()
        writer.finish()
        exit(0)
    }
    source.resume()
    return source
}

let shutdownSources = [installShutdownHandler(SIGINT), installShutdownHandler(SIGTERM)]

dispatchMain()
