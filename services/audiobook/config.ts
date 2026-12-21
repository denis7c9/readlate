import type { AudiobookVoice } from './types';

export const AUDIOBOOK_TRANSLATION_MODEL = 'gemini-3.5-flash-lite';
export const AUDIOBOOK_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const AUDIOBOOK_PIPELINE_VERSION = 1;

export const AUDIOBOOK_TARGET_SAMPLE_RATE = 24000;
export const AUDIOBOOK_MP3_KBPS = 64;
export const AUDIOBOOK_DEFAULT_PAUSE_MS = 1000;
export const AUDIOBOOK_DEFAULT_MAX_PAGES = 20;

export const AUDIOBOOK_TARGET_MIN_WORDS = 250;
export const AUDIOBOOK_TARGET_MAX_WORDS = 400;
export const AUDIOBOOK_MAX_PART_CHARS = 2800;

export const AUDIOBOOK_VOICES: readonly AudiobookVoice[] = [
  'Puck',
  'Kore',
  'Charon',
  'Fenrir',
  'Aoede',
];
export const DEFAULT_AUDIOBOOK_VOICE: AudiobookVoice = 'Puck';

/** Approximate speaking rate used only for UI duration estimates (words/minute). */
export const ESTIMATED_WORDS_PER_MINUTE = 145;

export interface BuildEnvFlags {
  apiKeyPresent: boolean;
  freeTierConfirmed: boolean;
}

export const getBuildEnvFlags = (): BuildEnvFlags => {
  // Access process.env.* directly without a `typeof process` guard so Vite's
  // `define` substitutes static string literals in browser bundles.
  const apiKey: string | undefined = process.env.GEMINI_API_KEY;
  const confirmed: string | undefined = process.env.READLATE_FREE_TIER_CONFIRMED;
  return {
    apiKeyPresent: Boolean(typeof apiKey === 'string' && apiKey.trim().length > 0),
    freeTierConfirmed: confirmed === 'true',
  };
};

export const AI_STUDIO_KEYS_URL = 'https://aistudio.google.com/apikey';
export const AI_STUDIO_RATE_LIMITS_URL = 'https://aistudio.google.com/rate-limit';
export const GEMINI_RATE_LIMITS_DOC_URL = 'https://ai.google.dev/gemini-api/docs/rate-limits';
export const GEMINI_PRICING_DOC_URL = 'https://ai.google.dev/gemini-api/docs/pricing';
export const GEMINI_BILLING_DOC_URL = 'https://ai.google.dev/gemini-api/docs/billing';
