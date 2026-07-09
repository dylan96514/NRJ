import AudioCaptureCore
import Foundation

// audio-capture: dumb capture helper — capture, frame, write. No business logic.
// Framed PCM (16kHz mono s16le) goes to stdout; all diagnostics go to stderr.
// Two producers, one writer thread: mic (0x01) via AVAudioEngine, system audio
// (0x02) via ScreenCaptureKit. Either channel failing to start is fatal.
// Permissions are checked/requested up front; denials exit 1 with a structured
// ERR code + the System Settings deep link — the Electron parent owns the
// actual "open System Settings" UX and retry policy.

// A dead reader must surface as an EPIPE write error we can report, not a silent kill.
signal(SIGPIPE, SIG_IGN)

let writer = FrameWriter()

// --to-wav <prefix>: debug/fixture mirror — each channel also lands in
// <prefix>-mic.wav / <prefix>-system.wav (16kHz mono s16le). The framed stdout
// stream is unchanged; redirect it to /dev/null when only the WAVs matter.
var wavSinks: [Channel: WavFileWriter] = [:]
if let flagIndex = CommandLine.arguments.firstIndex(of: "--to-wav") {
    guard flagIndex + 1 < CommandLine.arguments.count else {
        Log.error(code: "bad_arguments", "--to-wav requires a path prefix, e.g. --to-wav fixtures/korean")
        exit(2)
    }
    let prefix = CommandLine.arguments[flagIndex + 1]
    do {
        wavSinks[.mic] = try WavFileWriter(url: URL(fileURLWithPath: prefix + "-mic.wav"))
        wavSinks[.system] = try WavFileWriter(url: URL(fileURLWithPath: prefix + "-system.wav"))
    } catch {
        Log.error(code: "wav_create_failed", "\(error)")
        exit(2)
    }
    writer.tee = { channel, payload in
        guard let sink = wavSinks[channel] else { return }
        do {
            try sink.append(payload)
        } catch {
            // Disk-level failure (e.g. full): drop this sink, keep capturing.
            wavSinks[channel] = nil
            Log.warn("wav append failed for \(channel), abandoning that file: \(error)")
        }
    }
    Log.info("mirroring channels to \(prefix)-mic.wav / \(prefix)-system.wav")
}

func finalizeWavSinks() {
    for (channel, sink) in wavSinks {
        do {
            try sink.finish()
        } catch {
            Log.warn("wav finalize failed for \(channel): \(error)")
        }
    }
    wavSinks.removeAll()
}

writer.onFailure = { error in
    switch error {
    case .brokenPipe:
        Log.error(code: "stdout_closed", "reader closed the pipe; exiting")
    case .posix(let code):
        Log.error(code: "stdout_write_failed", "errno=\(code)")
    }
    finalizeWavSinks()
    exit(1)
}
writer.start()

let capture = MicCapture(writer: writer)
let systemCapture = SystemAudioCapture(writer: writer)
systemCapture.onStreamStopped = { error in
    Log.error(code: "system_capture_stopped", "stream died mid-run: \(error)")
    exit(1)
}

// One ordered startup task: mic permission is an async request, and a denied
// mic MUST fail loud here — AVAudioEngine would otherwise record silence.
Task {
    guard await Permissions.ensureMicAccess() else {
        Log.error(
            code: "mic_permission",
            "Microphone access not granted for this host app — a denied mic records "
                + "silence, so this is fatal. Grant it (open \"\(Permissions.micSettingsURL)\") "
                + "and relaunch the host."
        )
        exit(1)
    }
    do {
        try capture.start()
    } catch {
        Log.error(code: "mic_start_failed", "\(error)")
        exit(1)
    }

    if !Permissions.preflightScreenCapture() {
        // Advisory: audio-only grants on macOS 15+ can preflight false, so keep
        // going — SCStream start below is the authoritative check.
        Log.warn("screen-capture preflight negative; attempting capture anyway (first run shows the system prompt)")
    }
    do {
        try await systemCapture.start()
    } catch SystemAudioCapture.CaptureError.permissionDenied(let detail) {
        Log.error(
            code: "system_capture_permission",
            "Screen & System Audio Recording not granted for this host app "
                + "(open \"\(Permissions.screenSettingsURL)\"; grant is per host app "
                + "and needs a host relaunch): \(detail)"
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
        writer.finish() // drains the tee too, so the WAVs get every frame
        finalizeWavSinks()
        exit(0)
    }
    source.resume()
    return source
}

let shutdownSources = [installShutdownHandler(SIGINT), installShutdownHandler(SIGTERM)]

dispatchMain()
