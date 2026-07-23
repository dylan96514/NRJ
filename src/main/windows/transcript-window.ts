// The bare live-transcript window (P1-8): frameless-adjacent minimal window
// docked to the right edge. Main pushes segments/status over IPC; sends are
// queued until the renderer has loaded so early segments are never dropped.
import { BrowserWindow, screen } from 'electron';
import { fileURLToPath } from 'node:url';

import type { AsrSegmentEvent, AsrSessionStatus } from '../asr/provider.js';
import {
  IPC_SEGMENT,
  IPC_STATUS,
  type TranscriptSegmentIpc,
  type TranscriptStatusIpc,
} from '../../shared/ipc.js';

const PRELOAD = fileURLToPath(new URL('../../preload/transcript.cjs', import.meta.url));
const HTML = fileURLToPath(new URL('../../renderer/transcript.html', import.meta.url));

const WIDTH = 420;
const HEIGHT = 680;

export class TranscriptWindow {
  private readonly window: BrowserWindow;
  private ready = false;
  private readonly queue: Array<{ ipc: string; payload: unknown }> = [];

  constructor() {
    const workArea = screen.getPrimaryDisplay().workArea;
    this.window = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      x: workArea.x + workArea.width - WIDTH - 16,
      y: workArea.y + 16,
      title: 'NRJ transcript',
      webPreferences: {
        preload: PRELOAD,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    this.window.webContents.on('did-finish-load', () => {
      this.ready = true;
      for (const { ipc, payload } of this.queue.splice(0)) {
        this.window.webContents.send(ipc, payload);
      }
    });
    void this.window.loadFile(HTML);
  }

  pushSegment(segment: AsrSegmentEvent): void {
    const payload: TranscriptSegmentIpc = {
      channel: segment.channel,
      text: segment.text,
      isFinal: segment.isFinal,
      tStartMs: segment.tStartMs,
      tEndMs: segment.tEndMs,
    };
    this.send(IPC_SEGMENT, payload);
  }

  pushStatus(status: AsrSessionStatus): void {
    const text =
      status.state === 'failed'
        ? `${status.channel}: failed — ${status.reason}`
        : status.state === 'reconnecting'
          ? `${status.channel}: reconnecting (attempt ${status.attempt})…`
          : `${status.channel}: ${status.state}`;
    const kind: TranscriptStatusIpc['kind'] =
      status.state === 'failed' ? 'error' : status.state === 'connected' ? 'ok' : 'warn';
    this.send(IPC_STATUS, { text, kind } satisfies TranscriptStatusIpc);
  }

  pushMessage(text: string, kind: TranscriptStatusIpc['kind'] = 'ok'): void {
    this.send(IPC_STATUS, { text, kind } satisfies TranscriptStatusIpc);
  }

  get closed(): boolean {
    return this.window.isDestroyed();
  }

  private send(ipc: string, payload: unknown): void {
    if (this.window.isDestroyed()) return;
    if (!this.ready) {
      this.queue.push({ ipc, payload });
      return;
    }
    this.window.webContents.send(ipc, payload);
  }
}
