#!/usr/bin/env node
// Pipe a fixture WAV through the full ASR pipeline against a REAL provider.
// This is the bake-off tool (P1-9) and the per-provider sanity check.
//
//   node scripts/run-asr.mjs --file fixtures/english.wav --provider deepgram --lang en
//     [--channel mic|system] [--speed N] [--terms "Kakao,Scafold"]
//
// Interims stream to stderr (live view); finals stream to stdout; the
// assembled final transcript prints at the end. Degrades gracefully when the
// fixture is absent (fresh clones — see fixtures/README.md).
import 'dotenv/config';
import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { FileAudioSource } from '../dist/main/audio/file-source.js';
import { pipeAudio } from '../dist/main/asr/pipe.js';
import { DeepgramProvider } from '../dist/main/asr/deepgram.js';
import { RtzrProvider } from '../dist/main/asr/rtzr.js';
import { SonioxProvider } from '../dist/main/asr/soniox.js';
import { loadEnv, requireEnv } from '../dist/main/env.js';
import {
  boostTerms,
  buildCorrectionRules,
  correctFinalText,
  loadGlossary,
} from '../dist/main/context.js';

const { values } = parseArgs({
  options: {
    file: { type: 'string' },
    provider: { type: 'string' },
    lang: { type: 'string' },
    channel: { type: 'string', default: 'mic' },
    speed: { type: 'string', default: '1' },
    terms: { type: 'string' },
    glossary: { type: 'string', default: 'docs/glossary-seed.md' },
  },
});

const usage =
  'usage: run-asr.mjs --file <wav> --provider <deepgram> --lang <ko|en|mixed> ' +
  '[--channel mic|system] [--speed N] [--terms a,b,c]';
if (!values.file || !values.provider || !values.lang) {
  console.error(usage);
  process.exit(2);
}
if (!fs.existsSync(values.file)) {
  console.error(
    `SKIP: fixture ${values.file} not present on this machine (fixtures are local-only, ` +
      'see fixtures/README.md) — nothing to run.',
  );
  process.exit(0);
}

const env = loadEnv();
const providers = {
  deepgram: () => new DeepgramProvider({ apiKey: requireEnv(env, 'DEEPGRAM_API_KEY') }),
  rtzr: () =>
    new RtzrProvider({
      clientId: requireEnv(env, 'RTZR_CLIENT_ID'),
      clientSecret: requireEnv(env, 'RTZR_CLIENT_SECRET'),
    }),
  soniox: () => new SonioxProvider({ apiKey: requireEnv(env, 'SONIOX_API_KEY') }),
};
const makeProvider = providers[values.provider];
if (!makeProvider) {
  console.error(`unknown provider '${values.provider}' (have: ${Object.keys(providers).join(', ')})`);
  process.exit(2);
}

// --terms overrides the glossary-derived boost list; otherwise the glossary
// drives boosting AND the post-ASR correction pass, same as a real session.
const glossaryEntries = loadGlossary(values.glossary);
const correctionRules = buildCorrectionRules(glossaryEntries);
const glossaryTerms = values.terms
  ? values.terms.split(',').map((t) => t.trim())
  : glossaryEntries.length > 0
    ? boostTerms(glossaryEntries)
    : undefined;
const session = await makeProvider().start({
  langMode: values.lang,
  ...(glossaryTerms ? { glossaryTerms } : {}),
});

const finals = [];
const fmt = (ms) => `${(ms / 1000).toFixed(2)}s`;
session.on('segment', (seg) => {
  const stamp = `[${fmt(seg.tStartMs)}–${fmt(seg.tEndMs)} ${seg.channel}]`;
  if (seg.isFinal) {
    const { text, substitutions } = correctFinalText(seg.text, correctionRules);
    for (const sub of substitutions) {
      console.error(`glossary-correction: "${sub.from}" → "${sub.to}" (${sub.term})`);
    }
    finals.push({ ...seg, text });
    console.log(`FINAL   ${stamp} ${text}`);
  } else {
    console.error(`interim ${stamp} ${seg.text}`);
  }
});
session.on('status', (status) => console.error(`status: ${JSON.stringify(status)}`));
session.on('error', (error) => {
  console.error(`FATAL: ${error.message}`);
  process.exitCode = 1;
});

const source = new FileAudioSource({
  path: values.file,
  channel: values.channel,
  speed: Number(values.speed),
});
pipeAudio(source, session);
await source.start();
await session.stop();

if (session.gaps.length > 0) {
  console.error(`gaps (unrecoverable live): ${JSON.stringify(session.gaps)}`);
}
console.log('\n=== assembled final transcript ===');
console.log(finals.map((seg) => seg.text).join(' '));
