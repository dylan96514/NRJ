import Foundation

/// Channel tag for a PCM frame. The Electron side keys speaker attribution off this byte.
public enum Channel: UInt8 {
    case mic = 0x01
    case system = 0x02
}

/// Wire format: [1 byte channel tag][4 bytes payload length, UInt32 little-endian][payload].
/// Payload is 16kHz mono s16le PCM. The TypeScript reader must match this exactly.
public enum FrameCodec {
    public static let headerSize = 5

    public static func encodeHeader(channel: Channel, payloadLength: Int) -> Data {
        precondition(payloadLength >= 0 && payloadLength <= Int(UInt32.max))
        var data = Data(capacity: headerSize)
        data.append(channel.rawValue)
        withUnsafeBytes(of: UInt32(payloadLength).littleEndian) { data.append(contentsOf: $0) }
        return data
    }

    public static func encodeFrame(channel: Channel, payload: Data) -> Data {
        var frame = encodeHeader(channel: channel, payloadLength: payload.count)
        frame.append(payload)
        return frame
    }
}
