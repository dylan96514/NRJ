import AVFoundation
import XCTest
@testable import AudioCaptureCore

final class PcmDownsamplerTests: XCTestCase {
    /// One second of a 440Hz sine at 48kHz stereo float32 (a typical mic native
    /// format) must come out as ~32,000 bytes of non-silent s16le.
    func testSine48kStereoBecomes16kMonoS16le() throws {
        try assertOneSecondConverts(sampleRate: 48_000, channels: 2)
    }

    /// 44.1kHz is a non-integer ratio to 16kHz — catches hardcoded frame math.
    func testSine44_1kMonoBecomes16kMonoS16le() throws {
        try assertOneSecondConverts(sampleRate: 44_100, channels: 1)
    }

    private func assertOneSecondConverts(sampleRate: Double, channels: AVAudioChannelCount) throws {
        guard let inputFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: channels,
            interleaved: false
        ) else {
            return XCTFail("could not build input format")
        }
        let downsampler = try PcmDownsampler(inputFormat: inputFormat)

        let framesPerBuffer = AVAudioFrameCount(sampleRate / 10) // ~100ms, like the real tap
        let bufferCount = 10
        var totalBytes = 0
        var sawNonZeroSample = false
        var sampleIndex = 0

        for _ in 0..<bufferCount {
            guard let buffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: framesPerBuffer) else {
                return XCTFail("could not allocate input buffer")
            }
            buffer.frameLength = framesPerBuffer
            for channel in 0..<Int(channels) {
                let samples = buffer.floatChannelData![channel]
                for i in 0..<Int(framesPerBuffer) {
                    samples[i] = Float(sin(2.0 * .pi * 440.0 * Double(sampleIndex + i) / sampleRate) * 0.5)
                }
            }
            sampleIndex += Int(framesPerBuffer)

            let data = try downsampler.convert(buffer)
            totalBytes += data.count
            if !sawNonZeroSample {
                sawNonZeroSample = data.contains { $0 != 0 }
            }
        }

        // ~1s of audio → 16,000 samples → 32,000 bytes; allow resampler latency slack.
        XCTAssertEqual(totalBytes % 2, 0, "s16le stream must be an even byte count")
        XCTAssertGreaterThan(totalBytes, 31_000, "lost too many frames converting from \(sampleRate)Hz")
        XCTAssertLessThanOrEqual(totalBytes, 33_000, "produced too many frames converting from \(sampleRate)Hz")
        XCTAssertTrue(sawNonZeroSample, "sine input converted to pure silence")
    }
}
