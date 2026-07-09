import AVFoundation
import CoreGraphics

/// TCC checks for the two permissions capture needs. The helper only reports
/// and exits — opening System Settings is the parent's job — so every denial
/// message carries the deep link the parent (or a human at the CLI) can open.
public enum Permissions {
    public static let micSettingsURL =
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
    public static let screenSettingsURL =
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"

    /// Resolves mic TCC before the engine starts. This must be explicit: a
    /// denied mic does not fail AVAudioEngine, it silently delivers all-zero
    /// samples. `.notDetermined` shows the system prompt and waits for the answer.
    public static func ensureMicAccess() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return true
        case .notDetermined:
            return await AVCaptureDevice.requestAccess(for: .audio)
        default:
            return false
        }
    }

    /// Advisory only: on macOS 15+ a system-audio-only grant can pass TCC while
    /// screen-recording preflight still reports false, so a negative here must
    /// not abort — the SCStream start is the authoritative check (and surfaces
    /// the one-time system prompt when the status is not yet determined).
    public static func preflightScreenCapture() -> Bool {
        CGPreflightScreenCaptureAccess()
    }
}
