// NRJ Electron main process entry.
// P1 modes (calendar/popup/tray arrive in P2):
//   electron .                         → boots, logs readiness
//   electron . --smoke                 → window + fake segments, waits for the
//                                        renderer ack, prints SMOKE OK, quits
//   electron . --demo-file <wav> [--lang ko|en|mixed] [--provider NAME]
//                                      → fixture through the FULL pipeline into
//                                        the live transcript window
//   electron . --live [--lang …]       → real capture (mic+system) into the
//                                        window; Ctrl+C or close to stop
//   optional for both: --db <path> to persist finals, --glossary <path>
import 'dotenv/config';
import { app, ipcMain } from 'electron';
import { parseArgs } from 'node:util';

import { configuredKeys, loadEnv } from './env.js';
import { boostTerms, loadGlossary } from './context.js';
import { CaptureProcess } from './helper/capture.js';
import { FileAudioSource } from './audio/file-source.js';
import { pipeAudio } from './asr/pipe.js';
import { createProvider, defaultProviderFor, PROVIDER_NAMES, type ProviderName } from './asr/registry.js';
import type { LangMode } from './asr/provider.js';
import { NrjDb } from './db.js';
import { TranscriptRecorder } from './session.js';
import { TranscriptWindow } from './windows/transcript-window.js';
import { IPC_ACK } from '../shared/ipc.js';

const env = loadEnv();

const { values } = parseArgs({
  args: process.argv.slice(app.isPackaged ? 1 : 2),
  options: {
    smoke: { type: 'boolean', default: false },
    'demo-file': { type: 'string' },
    live: { type: 'boolean', default: false },
    lang: { type: 'string', default: 'ko' },
    provider: { type: 'string' },
    db: { type: 'string' },
    glossary: { type: 'string', default: 'docs/glossary-seed.md' },
  },
  strict: false,
});

function asLangMode(raw: unknown): LangMode {
  if (raw === 'ko' || raw === 'en' || raw === 'mixed') return raw;
  throw new Error(`--lang must be ko|en|mixed (got ${String(raw)})`);
}

async function runSmoke(): Promise<void> {
  const window = new TranscriptWindow();
  const acked = new Promise<void>((resolve) => ipcMain.once(IPC_ACK, () => resolve()));
  window.pushStatus({ state: 'connected', channel: 'mic' });
  window.pushSegment({
    channel: 'mic',
    text: '스모크 테스트 문장입니다.',
    isFinal: true,
    tStartMs: 0,
    tEndMs: 1500,
  });
  window.pushSegment({
    channel: 'system',
    text: 'Second smoke segment.',
    isFinal: true,
    tStartMs: 1500,
    tEndMs: 3000,
  });
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('renderer never acked')), 10_000),
  );
  await Promise.race([acked, timeout]);
  console.log('SMOKE OK');
  app.quit();
}

async function runPipeline(mode: { kind: 'file'; path: string } | { kind: 'live' }): Promise<void> {
  const langMode = asLangMode(values['lang']);
  const providerName = (values['provider'] as ProviderName | undefined) ?? defaultProviderFor(langMode);
  if (!PROVIDER_NAMES.includes(providerName)) {
    throw new Error(`--provider must be one of ${PROVIDER_NAMES.join('|')}`);
  }
  const glossary = loadGlossary(String(values['glossary']));
  const provider = createProvider(providerName, env);
  const window = new TranscriptWindow();
  window.pushMessage(`${providerName} · ${langMode} · ${mode.kind}`, 'ok');

  const session = await provider.start({
    langMode,
    ...(glossary.length > 0 ? { glossaryTerms: boostTerms(glossary) } : {}),
  });
  session.on('segment', (segment) => window.pushSegment(segment));
  session.on('status', (status) => window.pushStatus(status));
  session.on('error', (error) => {
    console.error(`ASR fatal: ${error.message}`);
    window.pushMessage(`ASR failed: ${error.message} — capture continues`, 'error');
  });

  if (values['db'] !== undefined) {
    const db = new NrjDb(String(values['db']));
    const meetingId = db.createMeeting({
      startedAt: new Date().toISOString(),
      title: mode.kind === 'file' ? `demo: ${mode.path}` : 'live test session',
      langMode,
    });
    new TranscriptRecorder(db, meetingId, glossary).attach(session);
    console.log(`persisting finals to ${String(values['db'])} (meeting ${meetingId})`);
  }

  if (mode.kind === 'file') {
    const source = new FileAudioSource({ path: mode.path });
    pipeAudio(source, session);
    await source.start();
    await session.stop();
    window.pushMessage('fixture finished — session closed', 'ok');
  } else {
    const capture = new CaptureProcess();
    pipeAudio(capture, session);
    capture.on('log', (event) => {
      if (event.level !== 'info') console.error(`[helper] ${event.raw}`);
    });
    capture.on('exit', (exit) => {
      if (exit.permissionDenied && exit.lastError?.settingsUrl) {
        window.pushMessage(`permission needed — open ${exit.lastError.settingsUrl}`, 'error');
      }
    });
    capture.start();
    let stopping = false;
    const stopAll = async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      const exit = await capture.stop();
      await session.stop();
      if (session.gaps.length > 0) console.warn(`ASR gaps: ${JSON.stringify(session.gaps)}`);
      if (exit.parseError !== null) console.error(`PCM stream error: ${exit.parseError.message}`);
    };
    app.on('before-quit', () => void stopAll());
    process.on('SIGINT', () => {
      void stopAll().then(() => app.quit());
    });
  }
}

void app.whenReady().then(async () => {
  try {
    if (values['smoke'] === true) {
      await runSmoke();
    } else if (values['demo-file'] !== undefined) {
      await runPipeline({ kind: 'file', path: String(values['demo-file']) });
    } else if (values['live'] === true) {
      await runPipeline({ kind: 'live' });
    } else {
      const keys = configuredKeys(env);
      console.log(
        `NRJ main ready (electron ${process.versions.electron ?? '?'}); ` +
          `configured keys: ${keys.length > 0 ? keys.join(', ') : 'none'}`,
      );
    }
  } catch (error) {
    console.error(`startup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    app.quit();
  }
});

// Menu-bar app: closing windows must not quit the app.
app.on('window-all-closed', () => {});
