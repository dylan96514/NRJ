// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "AudioCapture",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "AudioCaptureCore"),
        .executableTarget(name: "audio-capture", dependencies: ["AudioCaptureCore"]),
        .testTarget(name: "AudioCaptureCoreTests", dependencies: ["AudioCaptureCore"]),
    ]
)
