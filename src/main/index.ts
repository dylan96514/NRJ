// NRJ Electron main process entry. Scaffold stage (P1-1): boots, loads .env,
// reports readiness. Session manager, ASR wiring, and windows arrive in later
// P1 issues. `--smoke` prints SMOKE OK and quits — used by `make verify-p1`.
import 'dotenv/config';
import { app } from 'electron';

import { configuredKeys, loadEnv } from './env.js';

const env = loadEnv();

void app.whenReady().then(() => {
  const keys = configuredKeys(env);
  console.log(
    `NRJ main ready (electron ${process.versions.electron ?? '?'}); ` +
      `configured keys: ${keys.length > 0 ? keys.join(', ') : 'none'}`,
  );
  if (process.argv.includes('--smoke')) {
    console.log('SMOKE OK');
    app.quit();
  }
});

// Menu-bar app: closing windows must not quit (there are none yet anyway).
app.on('window-all-closed', () => {});
