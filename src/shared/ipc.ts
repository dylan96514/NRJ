// Types shared across the main-process/preload/renderer IPC boundary.
// Data flows ONE way: main → renderer (segments, statuses). The renderer
// never talks to ASR/LLM/Calendar and never sees credentials.

export interface TranscriptSegmentIpc {
  channel: 'mic' | 'system';
  text: string;
  isFinal: boolean;
  tStartMs: number;
  tEndMs: number;
}

export interface TranscriptStatusIpc {
  text: string;
  kind: 'ok' | 'warn' | 'error';
}

export const IPC_SEGMENT = 'transcript:segment';
export const IPC_STATUS = 'transcript:status';
export const IPC_ACK = 'transcript:ack';

/** Surface the preload exposes as window.nrj. */
export interface NrjRendererApi {
  onSegment(callback: (segment: TranscriptSegmentIpc) => void): void;
  onStatus(callback: (status: TranscriptStatusIpc) => void): void;
  /** Renderer-received acknowledgement — used by the --smoke check. */
  ack(): void;
}
