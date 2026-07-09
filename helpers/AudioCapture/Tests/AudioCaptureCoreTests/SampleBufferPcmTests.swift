import AVFoundation
import CoreMedia
import XCTest
@testable import AudioCaptureCore

final class SampleBufferPcmTests: XCTestCase {
    /// 48kHz stereo float32 non-interleaved — the typical SCStream delivery shape.
    /// Extracted buffer must survive the full path into PcmDownsampler.
    func testSine48kStereoFloat32ExtractsAndDownsamples() throws {
        try assertExtractsAndConverts(sampleRate: 48_000, channels: 2)
    }

    /// 16kHz mono — the shape we request from SCStream; downsampler acts as a
    /// float32→s16le cast at identity rate.
    func testSine16kMonoExtractsAndDownsamples() throws {
        try assertExtractsAndConverts(sampleRate: 16_000, channels: 1)
    }

    func testZeroFrameBufferReturnsNil() throws {
        let format = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false
        ))
        let sampleBuffer = try makeSampleBuffer(format: format, frames: 0)
        XCTAssertNil(try SampleBufferPcm.pcmBuffer(from: sampleBuffer))
    }

    /// A non-PCM audio format (AAC) must throw, not crash in AVAudioPCMBuffer.
    func testNonPcmFormatThrows() throws {
        var asbd = AudioStreamBasicDescription(
            mSampleRate: 48_000, mFormatID: kAudioFormatMPEG4AAC, mFormatFlags: 0,
            mBytesPerPacket: 0, mFramesPerPacket: 1024, mBytesPerFrame: 0,
            mChannelsPerFrame: 2, mBitsPerChannel: 0, mReserved: 0
        )
        var formatDescription: CMAudioFormatDescription?
        XCTAssertEqual(CMAudioFormatDescriptionCreate(
            allocator: kCFAllocatorDefault, asbd: &asbd,
            layoutSize: 0, layout: nil, magicCookieSize: 0, magicCookie: nil,
            extensions: nil, formatDescriptionOut: &formatDescription
        ), noErr)
        let sampleBuffer = try makeSampleBuffer(
            formatDescription: try XCTUnwrap(formatDescription), sampleRate: 48_000, frames: 1024
        )
        XCTAssertThrowsError(try SampleBufferPcm.pcmBuffer(from: sampleBuffer)) { error in
            guard case SampleBufferPcm.ExtractError.notPcmAudio = error else {
                return XCTFail("expected notPcmAudio, got \(error)")
            }
        }
    }

    // MARK: - Helpers

    /// Streams 10 sequential ~100ms sample buffers through extraction + one stateful
    /// downsampler, like the real SCStream callback does.
    private func assertExtractsAndConverts(sampleRate: Double, channels: AVAudioChannelCount) throws {
        let format = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: channels, interleaved: false
        ))
        let frames = AVAudioFrameCount(sampleRate / 10)
        var downsampler: PcmDownsampler?
        var totalBytes = 0
        var sawNonZeroSample = false

        for bufferIndex in 0..<10 {
            let sampleBuffer = try makeSampleBuffer(
                format: format, frames: frames, sine: true, startFrame: bufferIndex * Int(frames)
            )
            let pcm = try XCTUnwrap(SampleBufferPcm.pcmBuffer(from: sampleBuffer))
            XCTAssertEqual(pcm.frameLength, frames)
            XCTAssertEqual(pcm.format.sampleRate, sampleRate)
            XCTAssertEqual(pcm.format.channelCount, channels)

            // Built lazily from the first extracted buffer's format — like SystemAudioCapture.
            if downsampler == nil {
                downsampler = try PcmDownsampler(inputFormat: pcm.format)
            }
            let data = try XCTUnwrap(downsampler).convert(pcm)
            totalBytes += data.count
            if !sawNonZeroSample {
                sawNonZeroSample = data.contains { $0 != 0 }
            }
        }

        // ~1s of audio → 16,000 samples → 32,000 bytes; allow resampler latency slack.
        XCTAssertEqual(totalBytes % 2, 0, "s16le stream must be an even byte count")
        XCTAssertGreaterThan(totalBytes, 31_000, "lost too many frames from \(sampleRate)Hz")
        XCTAssertLessThanOrEqual(totalBytes, 33_000, "produced too many frames from \(sampleRate)Hz")
        XCTAssertTrue(sawNonZeroSample, "sine input extracted as pure silence")
    }

    /// Builds a CMSampleBuffer backed by a sine-filled (or silent) AVAudioPCMBuffer,
    /// mimicking what SCStream hands to its audio output.
    private func makeSampleBuffer(
        format: AVAudioFormat, frames: AVAudioFrameCount, sine: Bool = false, startFrame: Int = 0
    ) throws -> CMSampleBuffer {
        var formatDescription: CMAudioFormatDescription?
        XCTAssertEqual(CMAudioFormatDescriptionCreate(
            allocator: kCFAllocatorDefault, asbd: format.streamDescription,
            layoutSize: 0, layout: nil, magicCookieSize: 0, magicCookie: nil,
            extensions: nil, formatDescriptionOut: &formatDescription
        ), noErr)
        let sampleBuffer = try makeSampleBuffer(
            formatDescription: try XCTUnwrap(formatDescription),
            sampleRate: format.sampleRate, frames: frames
        )
        guard frames > 0 else { return sampleBuffer }

        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        pcm.frameLength = frames
        if sine {
            for channel in 0..<Int(format.channelCount) {
                let samples = try XCTUnwrap(pcm.floatChannelData)[channel]
                for i in 0..<Int(frames) {
                    samples[i] = Float(sin(2.0 * .pi * 440.0 * Double(startFrame + i) / format.sampleRate) * 0.5)
                }
            }
        }
        XCTAssertEqual(CMSampleBufferSetDataBufferFromAudioBufferList(
            sampleBuffer,
            blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault,
            flags: 0,
            bufferList: pcm.audioBufferList
        ), noErr)
        return sampleBuffer
    }

    private func makeSampleBuffer(
        formatDescription: CMAudioFormatDescription, sampleRate: Double, frames: AVAudioFrameCount
    ) throws -> CMSampleBuffer {
        var timing = CMSampleTimingInfo(
            duration: CMTime(value: 1, timescale: CMTimeScale(sampleRate)),
            presentationTimeStamp: .zero,
            decodeTimeStamp: .invalid
        )
        var sampleBuffer: CMSampleBuffer?
        XCTAssertEqual(CMSampleBufferCreate(
            allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
            makeDataReadyCallback: nil, refcon: nil,
            formatDescription: formatDescription, sampleCount: CMItemCount(frames),
            sampleTimingEntryCount: 1, sampleTimingArray: &timing,
            sampleSizeEntryCount: 0, sampleSizeArray: nil,
            sampleBufferOut: &sampleBuffer
        ), noErr)
        return try XCTUnwrap(sampleBuffer)
    }
}
