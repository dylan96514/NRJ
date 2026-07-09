import AVFoundation
import CoreMedia

/// Extracts the PCM contents of an audio CMSampleBuffer (as delivered by SCStream)
/// into an AVAudioPCMBuffer in the buffer's own format, ready for PcmDownsampler.
/// Copies the samples — at 16k/48k speech rates the copy is negligible and avoids
/// tying the AVAudioPCMBuffer's lifetime to the CMSampleBuffer's block buffer.
public enum SampleBufferPcm {
    public enum ExtractError: Error {
        case notPcmAudio
        case bufferAllocationFailed
        case copyFailed(OSStatus)
    }

    /// Returns nil for an empty buffer (zero frames — skip, not an error).
    /// Throws when the buffer is malformed: not linear PCM, unbuildable format,
    /// or the sample copy fails.
    public static func pcmBuffer(from sampleBuffer: CMSampleBuffer) throws -> AVAudioPCMBuffer? {
        let frameCount = CMSampleBufferGetNumSamples(sampleBuffer)
        if frameCount == 0 { return nil }

        guard let formatDescription = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(formatDescription),
              asbd.pointee.mFormatID == kAudioFormatLinearPCM,
              let format = AVAudioFormat(streamDescription: asbd)
        else {
            throw ExtractError.notPcmAudio
        }

        guard let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameCount)) else {
            throw ExtractError.bufferAllocationFailed
        }
        // frameLength must be set before the copy so the buffer list's byte sizes match.
        pcm.frameLength = AVAudioFrameCount(frameCount)

        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer,
            at: 0,
            frameCount: Int32(frameCount),
            into: pcm.mutableAudioBufferList
        )
        guard status == noErr else {
            throw ExtractError.copyFailed(status)
        }
        return pcm
    }
}
