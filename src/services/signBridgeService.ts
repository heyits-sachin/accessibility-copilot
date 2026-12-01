import { translateTextToSign } from './api';
import { compileSignSequence } from '../sign/signEngine';
import { matchCuratedSignPhrase } from '../utils/intentClassifier';
import type {
  CompiledSignSequence,
  SignLanguageCode,
  TranslateSignResponse,
} from '../types/communication';

export interface UnifiedSignTranslationResult {
  sequence: CompiledSignSequence;
  response: TranslateSignResponse;
  unsupportedConcepts: string[];
  semanticSummary: string;
  usedFallbackNotice?: string;
}

type CuratedSignMatch = NonNullable<ReturnType<typeof matchCuratedSignPhrase>>;

function normalizeCuratedMatchText(text: string): string {
  return text.toLowerCase().replace(/[?!.,।]/g, '').replace(/\s+/g, ' ').trim();
}

function isExactCuratedMatch(input: string, match: CuratedSignMatch): boolean {
  const normalizedInput = normalizeCuratedMatchText(input);
  return match.phrase.matchPatterns.some(
    (pattern) => normalizeCuratedMatchText(pattern) === normalizedInput
  );
}

function createCuratedResult(
  clean: string,
  signLanguage: SignLanguageCode,
  match: CuratedSignMatch
): UnifiedSignTranslationResult {
  const sequence = compileSignSequence(
    match.glossIds,
    clean,
    signLanguage,
    match.explanation
  );
  return {
    sequence,
    response: {
      signLanguage,
      originalText: clean,
      glossIds: match.glossIds,
      grammarNote: match.explanation,
      semanticSummary: match.phrase.label,
      unsupportedConcepts: [],
      nonManualMarker: 'neutral',
      source: 'verified-direct',
    },
    unsupportedConcepts: [],
    semanticSummary: match.phrase.label,
  };
}

/**
 * Shared Free-Form Text/Speech -> Sign Language Translation Service.
 * Used across Universal AI Chatbot ("Show in Sign Language"), Free-Form Sign Communication,
 * Two-Way Sign Bridge, and 3D Avatar Studio so sign translation logic is never duplicated.
 *
 * Pipeline:
 * 1) Exact curated phrases use verified local sequences; arbitrary English, Hindi, or Hinglish
 *    sentences use full-sentence semantic & grammatical translation via server-side Gemini.
 * 2) Compiles ONLY verified dictionary entries + explicit A-Z fingerspelling (never fabricates signs).
 * 3) Reports API errors for arbitrary sentences instead of silently substituting an approximate phrase.
 */
export async function translateSentenceToVerifiedSign(
  sentence: string,
  signLanguage: SignLanguageCode,
  signal?: AbortSignal
): Promise<UnifiedSignTranslationResult> {
  const clean = sentence.trim();
  if (!clean) {
    throw new Error('Please enter or speak a sentence to translate into sign language.');
  }

  const curatedMatch = matchCuratedSignPhrase(clean, signLanguage);
  const exactCuratedMatch =
    curatedMatch && isExactCuratedMatch(clean, curatedMatch) ? curatedMatch : null;

  if (exactCuratedMatch) {
    return createCuratedResult(clean, signLanguage, exactCuratedMatch);
  }

  const res = await translateTextToSign(clean, signLanguage, signal);
  const sequence = compileSignSequence(
    res.glossIds,
    clean,
    signLanguage,
    res.grammarNote
  );

  const unsupported = Array.from(
    new Set([
      ...(res.unsupportedConcepts ?? []),
      ...sequence.unmappedTokens,
    ])
  );

  return {
    sequence,
    response: res,
    unsupportedConcepts: unsupported,
    semanticSummary: res.semanticSummary || clean,
  };
}

const PENDING_SIGN_STORAGE_KEY = 'accessibility_copilot_pending_sign_text_v1';
const PENDING_READING_STORAGE_KEY = 'accessibility_copilot_pending_reading_text_v1';

export function queueTextForSignAvatar(text: string): void {
  try {
    window.sessionStorage.setItem(PENDING_SIGN_STORAGE_KEY, text.trim());
  } catch {
    // Ignore storage errors
  }
}

export function consumeQueuedSignText(): string | null {
  try {
    const val = window.sessionStorage.getItem(PENDING_SIGN_STORAGE_KEY);
    if (val) {
      window.sessionStorage.removeItem(PENDING_SIGN_STORAGE_KEY);
      return val;
    }
  } catch {
    // Ignore
  }
  return null;
}

export function queueTextForReadingAssistant(text: string): void {
  try {
    window.sessionStorage.setItem(PENDING_READING_STORAGE_KEY, text.trim());
  } catch {
    // Ignore
  }
}

export function consumeQueuedReadingText(): string | null {
  try {
    const val = window.sessionStorage.getItem(PENDING_READING_STORAGE_KEY);
    if (val) {
      window.sessionStorage.removeItem(PENDING_READING_STORAGE_KEY);
      return val;
    }
  } catch {
    // Ignore
  }
  return null;
}
