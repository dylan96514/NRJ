// The personal context system — the "Kakao, not cacao" layer (CLAUDE.md).
// glossary.md format, one entry per line:
//
//   term | Korean/alt spellings & common mis-hearings | one-line note
//
// Column conventions this module relies on:
// - Column 1 is the canonical spelling (usually Latin).
// - Column 2 is comma-separated. Its FIRST Hangul entry is the canonical
//   Korean spelling; everything else is treated as a mis-hearing/mis-render
//   the correction pass may rewrite. Parenthetical annotations like
//   "클라우드 (mis-hearing)" are stripped for matching.
//
// Used in three places: (1) ASR keyword boosting — boostTerms() feeds each
// provider, which applies its own documented constraints (rtzr: Hangul ≤20
// chars ≤100; deepgram: keyterm ≤100 nova-3; soniox: context.terms ≤~10k
// chars); (2) summarizer prompt (P3); (3) MCP get_glossary (P4).
// Plus the post-ASR correction pass: correctFinalText(), conservative by
// contract — exact-token matches only, never inside a longer word/Hangul run
// (so "카카오에서" is left alone — a missed fix beats a wrong one), every
// substitution logged by the caller from the returned list.
import { readFileSync } from 'node:fs';

export interface GlossaryEntry {
  /** Canonical spelling (column 1). */
  term: string;
  /** Column 2 entries, annotations stripped, in order. */
  alts: string[];
  note: string;
}

export function parseGlossary(markdown: string): GlossaryEntry[] {
  const entries: GlossaryEntry[] = [];
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const columns = line.split('|').map((c) => c.trim());
    if (columns.length < 2 || columns[0]?.length === 0) {
      console.warn(`[glossary] skipping malformed line: "${line.slice(0, 80)}"`);
      continue;
    }
    const alts = (columns[1] ?? '')
      .split(',')
      .map((alt) => alt.replace(/\s*\([^)]*\)\s*$/, '').trim()) // strip "(mis-hearing)" etc.
      .filter((alt) => alt.length > 0);
    entries.push({ term: columns[0] ?? '', alts, note: columns[2] ?? '' });
  }
  return entries;
}

/** Missing glossary is a normal state (fresh install) — empty, with a note. */
export function loadGlossary(filePath: string): GlossaryEntry[] {
  let markdown: string;
  try {
    markdown = readFileSync(filePath, 'utf8');
  } catch {
    console.warn(`[glossary] ${filePath} not found — running without personal context`);
    return [];
  }
  return parseGlossary(markdown);
}

const HANGUL_RE = /[가-힣]/;

function canonicalHangul(entry: GlossaryEntry): string | null {
  return entry.alts.find((alt) => HANGUL_RE.test(alt)) ?? null;
}

/**
 * Terms worth boosting: canonical spellings only (column 1 + the canonical
 * Korean form). Mis-hearings are deliberately EXCLUDED — boosting "cacao"
 * would encourage exactly the output we're trying to prevent.
 */
export function boostTerms(entries: readonly GlossaryEntry[]): string[] {
  const terms = new Set<string>();
  for (const entry of entries) {
    if (entry.term.length > 0) terms.add(entry.term);
    const korean = canonicalHangul(entry);
    if (korean !== null) terms.add(korean);
  }
  return [...terms];
}

export interface Substitution {
  from: string;
  to: string;
  /** Which glossary term drove the fix (for the audit log). */
  term: string;
}

interface CorrectionRule {
  alt: string;
  target: string;
  term: string;
  pattern: RegExp;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build the correction rules once per glossary load. A mis-heard alt maps to
 * the canonical form IN ITS OWN SCRIPT: Latin mis-hearings → column 1
 * ("cacao" → "Kakao"), Hangul mis-hearings → the canonical Korean spelling
 * ("클라우드" → "클로드") — the transcript's language is never changed.
 * Ambiguity guards: an alt that IS a canonical form (its own entry's or any
 * other entry's) or that maps to two different targets is never rewritten.
 */
export function buildCorrectionRules(entries: readonly GlossaryEntry[]): CorrectionRule[] {
  const canonicals = new Set<string>();
  for (const entry of entries) {
    canonicals.add(entry.term.toLowerCase());
    const korean = canonicalHangul(entry);
    if (korean !== null) canonicals.add(korean);
  }
  const byAlt = new Map<string, { target: string; term: string; ambiguous: boolean }>();
  for (const entry of entries) {
    const korean = canonicalHangul(entry);
    for (const alt of entry.alts) {
      if (canonicals.has(alt.toLowerCase())) continue; // legitimate spelling, not a mis-hearing
      const target = HANGUL_RE.test(alt) ? korean ?? entry.term : entry.term;
      if (alt === target) continue;
      const existing = byAlt.get(alt.toLowerCase());
      if (existing !== undefined && existing.target !== target) {
        existing.ambiguous = true; // claimed by two entries — never rewrite
        continue;
      }
      byAlt.set(alt.toLowerCase(), { target, term: entry.term, ambiguous: false });
    }
  }
  const rules: CorrectionRule[] = [];
  for (const [altLower, { target, term, ambiguous }] of byAlt) {
    if (ambiguous) continue;
    const escaped = escapeRegExp(altLower);
    // Exact-token boundaries. \b is ASCII-only, so Hangul needs lookarounds;
    // both scripts refuse to match inside a longer run of their own script.
    const pattern = HANGUL_RE.test(altLower)
      ? new RegExp(`(?<![가-힣])${escaped}(?![가-힣])`, 'g')
      : new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'gi');
    rules.push({ alt: altLower, target, term, pattern });
  }
  return rules;
}

/**
 * The post-ASR correction pass. FINAL segments only (interims are transient).
 * Returns the corrected text plus every substitution made — callers must log
 * them (hard problem #8: an unaudited rewrite is a silent lie).
 */
export function correctFinalText(
  text: string,
  rules: readonly CorrectionRule[],
): { text: string; substitutions: Substitution[] } {
  let corrected = text;
  const substitutions: Substitution[] = [];
  for (const rule of rules) {
    corrected = corrected.replace(rule.pattern, (match) => {
      substitutions.push({ from: match, to: rule.target, term: rule.term });
      return rule.target;
    });
  }
  return { text: corrected, substitutions };
}
