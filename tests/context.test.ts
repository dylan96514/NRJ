import { describe, expect, it, vi, afterEach } from 'vitest';

import {
  boostTerms,
  buildCorrectionRules,
  correctFinalText,
  parseGlossary,
  type GlossaryEntry,
} from '../src/main/context.js';
import { sanitizeDeepgramKeyterms } from '../src/main/asr/deepgram.js';

afterEach(() => vi.restoreAllMocks());

const SEED = `# NRJ Glossary — canonical vocabulary
# Format: term | Korean/alt spellings & common mis-hearings | note

Kakao | 카카오, cacao, kaka오 | Dylan's employer. Never "cacao".
Scafold | 스캐폴드, Scaffold, 스카폴드 | Dylan's startup (ONE F). scafold.ai
Claude | 클로드, 클라우드 (mis-hearing) | Anthropic's AI.
MLV | 엠엘브이, MamLaViet | MamLaViet Inc.
`;

function entries(): GlossaryEntry[] {
  return parseGlossary(SEED);
}

describe('parseGlossary', () => {
  it('parses seed-format lines, skipping comments and blanks', () => {
    const parsed = entries();
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toEqual({
      term: 'Kakao',
      alts: ['카카오', 'cacao', 'kaka오'],
      note: `Dylan's employer. Never "cacao".`,
    });
  });

  it('strips parenthetical annotations from alts', () => {
    const claude = entries()[2];
    expect(claude?.alts).toEqual(['클로드', '클라우드']);
  });

  it('warns and skips malformed lines', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseGlossary('just some prose without pipes\nKakao | 카카오 | ok')).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('boostTerms', () => {
  it('boosts canonical spellings only — mis-hearings are excluded', () => {
    const terms = boostTerms(entries());
    expect(terms).toContain('Kakao');
    expect(terms).toContain('카카오');
    expect(terms).toContain('Scafold');
    expect(terms).toContain('스캐폴드');
    expect(terms).not.toContain('cacao'); // boosting the mis-hearing would backfire
    expect(terms).not.toContain('Scaffold');
    expect(terms).not.toContain('클라우드');
  });
});

describe('correctFinalText', () => {
  const rules = buildCorrectionRules(entries());

  it('corrects Latin mis-hearings to the Latin canonical, whole words only', () => {
    const { text, substitutions } = correctFinalText('The cacao team shipped Cacao Pay.', rules);
    expect(text).toBe('The Kakao team shipped Kakao Pay.');
    expect(substitutions).toEqual([
      { from: 'cacao', to: 'Kakao', term: 'Kakao' },
      { from: 'Cacao', to: 'Kakao', term: 'Kakao' },
    ]);
  });

  it('corrects Hangul mis-hearings to the Korean canonical', () => {
    const { text } = correctFinalText('클라우드 말고 스카폴드 얘기예요', rules);
    expect(text).toBe('클로드 말고 스캐폴드 얘기예요');
  });

  it('never substitutes inside a longer token (missed fix beats wrong fix)', () => {
    expect(correctFinalText('카카오에서 클라우드에 배포했어요', rules).text).toBe(
      '카카오에서 클라우드에 배포했어요', // 클라우드에 has an attached particle — untouched
    );
    expect(correctFinalText('the cacaos were scaffolding', rules).text).toBe(
      'the cacaos were scaffolding',
    );
  });

  it('fixes cross-script mangles like kaka오 to the Korean canonical', () => {
    expect(correctFinalText('kaka오 미팅', rules).text).toBe('카카오 미팅');
  });

  it('never rewrites an alt that is itself a canonical form elsewhere', () => {
    const tricky = parseGlossary(
      'Scafold | 스캐폴드, Scaffold | startup\nScaffoldCo | Scafold | some other company',
    );
    const trickyRules = buildCorrectionRules(tricky);
    // "Scafold" is canonical for entry 1, so entry 2's alt must not rewrite it.
    expect(correctFinalText('We use Scafold daily', trickyRules).text).toBe('We use Scafold daily');
  });

  it('never rewrites an alt claimed by two entries with different targets', () => {
    const conflicted = parseGlossary('Kakao | cacao | a\nCacaoLabs | cacao | b');
    expect(correctFinalText('pure cacao', buildCorrectionRules(conflicted)).text).toBe(
      'pure cacao',
    );
  });

  it('leaves text with no matches untouched and reports zero substitutions', () => {
    const result = correctFinalText('완전 무관한 문장 with English.', rules);
    expect(result.text).toBe('완전 무관한 문장 with English.');
    expect(result.substitutions).toEqual([]);
  });
});

describe('sanitizeDeepgramKeyterms', () => {
  it('keeps Latin terms, drops Hangul-only terms silently, caps at 100', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(sanitizeDeepgramKeyterms(['Kakao', '카카오', 'Scafold', ' '])).toEqual([
      'Kakao',
      'Scafold',
    ]);
    const many = Array.from({ length: 120 }, (_, i) => `term${i}`);
    expect(sanitizeDeepgramKeyterms(many)).toHaveLength(100);
  });
});
