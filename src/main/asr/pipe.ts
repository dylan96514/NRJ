// The seam between an audio source and an ASR session. Both live sources
// (CaptureProcess) and fixture playback (FileAudioSource) emit the same
// 'frame' events, so everything downstream is source-agnostic — this is what
// makes --from-file exercise the FULL pipeline.
import type { PcmFrame } from '../helper/frames.js';
import type { AsrSession } from './provider.js';

export interface FrameSource {
  on(event: 'frame', listener: (frame: PcmFrame) => void): unknown;
}

export function pipeAudio(source: FrameSource, session: AsrSession): void {
  source.on('frame', (frame) => session.sendAudio(frame.channel, frame.payload));
}
