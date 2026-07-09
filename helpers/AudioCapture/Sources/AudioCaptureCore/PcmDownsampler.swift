import AVFoundation

/// Converts buffers from the input device's native format to 16kHz mono s16le.
/// Stateful: the converter carries resampler state across calls, so feed buffers
/// in order from a single stream and use one instance per stream.
public final class PcmDownsampler {
    public static let outputSampleRate: Double = 16_000

    public enum DownsampleError: Error {
        case unsupportedInputFormat
        case bufferAllocationFailed
        case conversionFailed(String)
    }

    private let converter: AVAudioConverter
    private let outputFormat: AVAudioFormat
    private let ratio: Double

    public init(inputFormat: AVAudioFormat) throws {
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
              let outputFormat = AVAudioFormat(
                  commonFormat: .pcmFormatInt16,
                  sampleRate: Self.outputSampleRate,
                  channels: 1,
                  interleaved: true
              ),
              let converter = AVAudioConverter(from: inputFormat, to: outputFormat)
        else {
            throw DownsampleError.unsupportedInputFormat
        }
        self.converter = converter
        self.outputFormat = outputFormat
        self.ratio = Self.outputSampleRate / inputFormat.sampleRate
    }

    /// Converts one input buffer. Output length is computed from the actual
    /// sample-rate ratio (a 44.1kHz mic must not truncate); the resampler's small
    /// latency means individual calls can run a few frames over or under.
    public func convert(_ buffer: AVAudioPCMBuffer) throws -> Data {
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else {
            throw DownsampleError.bufferAllocationFailed
        }
        var fed = false
        var conversionError: NSError?
        let status = converter.convert(to: out, error: &conversionError) { _, outStatus in
            if fed {
                outStatus.pointee = .noDataNow
                return nil
            }
            fed = true
            outStatus.pointee = .haveData
            return buffer
        }
        if status == .error {
            throw DownsampleError.conversionFailed(conversionError?.localizedDescription ?? "unknown")
        }
        guard let channelData = out.int16ChannelData else {
            throw DownsampleError.conversionFailed("converter produced no int16 channel data")
        }
        return Data(bytes: channelData[0], count: Int(out.frameLength) * MemoryLayout<Int16>.size)
    }
}
