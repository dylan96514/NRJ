// Provider construction + language-mode routing in one place (CLAUDE.md
// table). run-asr.mjs and the app share this so the bake-off exercises
// exactly what real sessions run.
import { requireEnv, type Env } from '../env.js';
import type { AsrProvider, LangMode } from './provider.js';
import { DeepgramProvider } from './deepgram.js';
import { RtzrProvider } from './rtzr.js';
import { SonioxProvider } from './soniox.js';

export type ProviderName = 'deepgram' | 'rtzr' | 'soniox';

export const PROVIDER_NAMES: readonly ProviderName[] = ['deepgram', 'rtzr', 'soniox'];

export function createProvider(name: ProviderName, env: Env): AsrProvider {
  switch (name) {
    case 'deepgram':
      return new DeepgramProvider({ apiKey: requireEnv(env, 'DEEPGRAM_API_KEY') });
    case 'rtzr':
      return new RtzrProvider({
        clientId: requireEnv(env, 'RTZR_CLIENT_ID'),
        clientSecret: requireEnv(env, 'RTZR_CLIENT_SECRET'),
      });
    case 'soniox':
      return new SonioxProvider({ apiKey: requireEnv(env, 'SONIOX_API_KEY') });
  }
}

/**
 * Routing per CLAUDE.md. Mixed routes to the Soniox CANDIDATE until decision
 * D1 lands; if Soniox fails the bake-off this flips to 'rtzr'.
 */
export function defaultProviderFor(langMode: LangMode): ProviderName {
  switch (langMode) {
    case 'en':
      return 'deepgram';
    case 'ko':
      return 'rtzr';
    case 'mixed':
      return 'soniox';
  }
}
