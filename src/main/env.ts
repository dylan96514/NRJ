// Typed access to .env — main process only; the renderer NEVER sees these.
// All keys are optional (phases arrive incrementally); call requireEnv() at
// the point of use so a missing key fails with a message naming it.
import { z } from 'zod';

/** `KEY=` in a .env file yields '' — treat that the same as absent. */
const optionalKey = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(1).optional(),
);

const EnvSchema = z.object({
  RTZR_CLIENT_ID: optionalKey,
  RTZR_CLIENT_SECRET: optionalKey,
  SONIOX_API_KEY: optionalKey,
  DEEPGRAM_API_KEY: optionalKey,
  ANTHROPIC_API_KEY: optionalKey,
  GOOGLE_OAUTH_CLIENT_ID: optionalKey,
  GOOGLE_OAUTH_CLIENT_SECRET: optionalKey,
});

export type Env = z.infer<typeof EnvSchema>;
export type EnvKey = keyof Env;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return EnvSchema.parse(source);
}

export function requireEnv(env: Env, key: EnvKey): string {
  const value = env[key];
  if (value === undefined) {
    throw new Error(`${key} is not set — add it to .env (see .env.example)`);
  }
  return value;
}

/** Names of the keys that are present — for startup logging. Never log values. */
export function configuredKeys(env: Env): EnvKey[] {
  return (Object.keys(EnvSchema.shape) as EnvKey[]).filter((key) => env[key] !== undefined);
}
