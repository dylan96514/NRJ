// Transcript window renderer: pure DOM, data arrives only via the preload's
// window.nrj API. me (mic) = right/green, them (system) = left/grey; interim
// segments live in one replaceable bubble per channel until a final lands.
import type { NrjRendererApi, TranscriptSegmentIpc } from '../shared/ipc.js';

declare global {
  interface Window {
    nrj: NrjRendererApi;
  }
}

const statusEl = document.getElementById('status');
const listEl = document.getElementById('list');
if (statusEl === null || listEl === null) throw new Error('transcript.html scaffold missing');

const interims: Partial<Record<TranscriptSegmentIpc['channel'], HTMLElement>> = {};
let received = 0;
let acked = false;

function sideClass(channel: TranscriptSegmentIpc['channel']): 'me' | 'them' {
  return channel === 'mic' ? 'me' : 'them';
}

function stamp(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

window.nrj.onSegment((segment) => {
  received += 1;
  const side = sideClass(segment.channel);
  if (segment.isFinal) {
    interims[segment.channel]?.remove();
    delete interims[segment.channel];
    const bubble = document.createElement('div');
    bubble.className = `bubble ${side}`;
    bubble.textContent = segment.text;
    const time = document.createElement('span');
    time.className = 'stamp';
    time.textContent = stamp(segment.tStartMs);
    bubble.appendChild(time);
    listEl.appendChild(bubble);
  } else {
    let bubble = interims[segment.channel];
    if (bubble === undefined) {
      bubble = document.createElement('div');
      bubble.className = `bubble interim ${side}`;
      interims[segment.channel] = bubble;
      listEl.appendChild(bubble);
    }
    bubble.textContent = segment.text;
  }
  listEl.scrollTop = listEl.scrollHeight;
  if (!acked && received >= 2) {
    acked = true; // --smoke uses this to prove main→preload→renderer works
    window.nrj.ack();
  }
});

window.nrj.onStatus((status) => {
  statusEl.textContent = status.text;
  statusEl.className = status.kind === 'ok' ? '' : status.kind;
});
