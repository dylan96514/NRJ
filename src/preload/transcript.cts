// Preload for the transcript window. Sandboxed CJS (hence .cts) — exposes a
// minimal one-way API; no Node, no credentials, no outbound channels beyond
// the ack ping.
import { contextBridge, ipcRenderer } from 'electron';

import type { NrjRendererApi } from '../shared/ipc.js' with { 'resolution-mode': 'import' };

const IPC_SEGMENT = 'transcript:segment';
const IPC_STATUS = 'transcript:status';
const IPC_ACK = 'transcript:ack';

const api: NrjRendererApi = {
  onSegment: (callback) => {
    ipcRenderer.on(IPC_SEGMENT, (_event, segment) => callback(segment));
  },
  onStatus: (callback) => {
    ipcRenderer.on(IPC_STATUS, (_event, status) => callback(status));
  },
  ack: () => ipcRenderer.send(IPC_ACK),
};

contextBridge.exposeInMainWorld('nrj', api);
