import { GoogleGenAI, Modality } from '@google/genai';
import {
  AUDIOBOOK_TRANSLATION_MODEL,
  AUDIOBOOK_TTS_MODEL,
  getBuildEnvFlags,
} from './config';
import type { AudiobookJobError, AudiobookVoice, SentenceSpan, TranslatedSentence } from './types';

export interface TtsAudioResult {
  bytes: ArrayBuffer;
  mimeType: string;
}

export interface AudiobookProvider {
  translateSentences(params: {
    sentences: SentenceSpan[];
    targetLanguageName: string;
    model: string;
    signal?: AbortSignal;
  }): Promise<TranslatedSentence[]>;

  synthesizeSpeech(params: {
    text: string;
    voice: AudiobookVoice;
    model: string;
    signal?: AbortSignal;
  }): Promise<TtsAudioResult>;
}

export class AudiobookApiError extends Error {
  constructor(public readonly info: AudiobookJobError) {
    super(info.message);
    this.name = 'AudiobookApiError';
  }
}

const BAD_FINISH_REASONS = new Set([
  'MAX_TOKENS',
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MALFORMED_FUNCTION_CALL',
]);

/**
 * Returns the epoch timestamp of the next midnight in America/Los_Angeles
 * (US Pacific Time), used only as an estimate for Gemini daily quota resets.
 */
export const getNextPacificMidnightEpochMs = (nowMs: number = Date.now()): number => {
  const tz = 'America/Los_Angeles';
  const partsFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const getParts = (ms: number) => {
    const map: Record<string, number> = {};
    for (const part of partsFmt.formatToParts(new Date(ms))) {
      if (part.type !== 'literal') map[part.type] = Number(part.value);
    }
    return map;
  };
  const nowParts = getParts(nowMs);
  // Start with UTC midnight of tomorrow's Pacific calendar date and refine by PT offset.
  const targetUtc = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1, 0, 0, 0);
  const probe1 = getParts(targetUtc);
  const offsetHours1 = (probe1.hour === 24 ? 0 : probe1.hour) + (probe1.day !== nowParts.day + 1 ? -24 : 0);
  // Shift backward/forward so the PT clock lands cleanly at 00:00:00.
  let candidate = targetUtc - offsetHours1 * 3600_000;
  // Refine once for DST transition days.
  const probe2 = getParts(candidate);
  const h2 = probe2.hour === 24 ? 0 : probe2.hour;
  if (h2 !== 0) {
    const delta = h2 > 12 ? 24 - h2 : -h2;
    candidate += delta * 3600_000;
  }
  if (candidate <= nowMs) candidate += 24 * 3600_000;
  return candidate;
};

/**
 * Validates that a batched translation JSON response matches every requested
 * sentence ID with non-empty, non-placeholder text and no truncation.
 */
export const validateTranslationResponse = (
  rawText: string | undefined,
  sentences: SentenceSpan[],
  finishReason?: string,
): TranslatedSentence[] => {
  if (finishReason && BAD_FINISH_REASONS.has(finishReason)) {
    throw new AudiobookApiError({
      kind: 'invalid_response',
      message: `Translation stopped early (${finishReason}). No partial result was saved.`,
    });
  }
  if (!rawText || !rawText.trim()) {
    throw new AudiobookApiError({
      kind: 'invalid_response',
      message: 'Received an empty translation response.',
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new AudiobookApiError({
      kind: 'invalid_response',
      message: 'Translation response was not valid JSON.',
    });
  }

  const items = typeof parsed === 'object' && parsed !== null && 'items' in parsed
    ? (parsed as { items: unknown }).items
    : null;
  if (!Array.isArray(items)) {
    throw new AudiobookApiError({
      kind: 'invalid_response',
      message: 'Translation response is missing the items list.',
    });
  }

  const expectedIds = new Set(sentences.map(s => s.id));
  const seen = new Map<number, string>();

  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const id = (item as { id?: unknown }).id;
    const translation = (item as { translation?: unknown }).translation;
    if (typeof id !== 'number' || !Number.isInteger(id)) {
      throw new AudiobookApiError({
        kind: 'invalid_response',
        message: 'Translation response included an invalid sentence ID.',
      });
    }
    if (!expectedIds.has(id) || seen.has(id)) {
      throw new AudiobookApiError({
        kind: 'invalid_response',
        message: 'Translation response contained unexpected or duplicate sentence IDs.',
      });
    }
    if (typeof translation !== 'string') {
      throw new AudiobookApiError({
        kind: 'invalid_response',
        message: 'Translation response contained non-text content.',
      });
    }
    const clean = translation.trim();
    if (!clean || clean === 'Could not translate.') {
      throw new AudiobookApiError({
        kind: 'invalid_response',
        message: 'Translation response was empty or incomplete.',
      });
    }
    seen.set(id, clean);
  }

  if (seen.size !== expectedIds.size) {
    throw new AudiobookApiError({
      kind: 'invalid_response',
      message: `Translation response missed ${expectedIds.size - seen.size} sentence(s).`,
    });
  }

  return sentences.map(s => ({ id: s.id, translation: seen.get(s.id)! }));
};

/**
 * Classifies Gemini SDK / HTTP errors without leaking keys, book text, or raw
 * API response payloads.
 */
export const classifyGeminiError = (error: unknown, nowMs: number = Date.now()): AudiobookJobError => {
  if (error instanceof AudiobookApiError) return error.info;

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      kind: 'network',
      message: 'You are offline. Saved parts remain ready; reconnect and click Resume.',
    };
  }

  const errObj = typeof error === 'object' && error !== null
    ? error as { status?: number; code?: number; name?: string; message?: string }
    : {};
  const status = typeof errObj.status === 'number'
    ? errObj.status
    : typeof errObj.code === 'number'
      ? errObj.code
      : undefined;
  const rawMessage = typeof errObj.message === 'string' ? errObj.message : '';
  const lower = rawMessage.toLowerCase();

  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('rate limit') || lower.includes('quota')) {
    const retryMatch = /retry(?:\s*in|delay["']?\s*[:=]\s*["']?)\s*(\d+(?:\.\d+)?)\s*s/i.exec(rawMessage);
    const retrySeconds = retryMatch ? Math.ceil(Number(retryMatch[1])) : undefined;

    if (lower.includes('perday') || lower.includes('per day') || lower.includes('daily')) {
      return {
        kind: 'rate_limit_daily',
        message: 'Free Tier daily quota reached (429). Ready parts remain available. Typical reset is around midnight US Pacific Time.',
        retryAt: getNextPacificMidnightEpochMs(nowMs),
      };
    }

    if (lower.includes('perminute') || lower.includes('per minute') || retrySeconds !== undefined) {
      return {
        kind: 'rate_limit_minute',
        message: retrySeconds !== undefined
          ? `Free Tier rate limit reached (429). Try resuming in about ${retrySeconds}s.`
          : 'Free Tier per-minute rate limit reached (429). Wait briefly and click Resume.',
        retryAfterSeconds: retrySeconds,
        retryAt: retrySeconds !== undefined ? nowMs + retrySeconds * 1000 : undefined,
      };
    }

    return {
      kind: 'rate_limit_unknown',
      message: 'Gemini returned 429 (rate limit or quota exhausted). Check your project limits in AI Studio before resuming.',
    };
  }

  if (status === 403 || lower.includes('permission_denied') || lower.includes('forbidden')) {
    return {
      kind: 'forbidden',
      message: 'Access denied (403). Check that the configured key belongs to the right Gemini Free Tier project.',
    };
  }

  if (status === 404 || lower.includes('not found') || lower.includes('model')) {
    return {
      kind: 'model_error',
      message: 'Configured Gemini model is unavailable for this project. Saved parts were kept; verify model access in AI Studio.',
    };
  }

  if (
    errObj.name === 'TypeError'
    || lower.includes('failed to fetch')
    || lower.includes('network')
    || lower.includes('fetch')
  ) {
    return {
      kind: 'network',
      message: 'Network error while reaching Gemini. Saved parts remain available; click Resume when back online.',
    };
  }

  return {
    kind: 'model_error',
    message: 'Gemini request failed. Saved parts remain available; verify project status and try again.',
  };
};

const base64ToArrayBuffer = (base64: string): ArrayBuffer => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
};

const assertFreeTierAllowed = (): string => {
  const flags = getBuildEnvFlags();
  if (!flags.apiKeyPresent) {
    throw new AudiobookApiError({
      kind: 'missing_key',
      message: 'GEMINI_API_KEY is not configured in this build. You can preview ranges and play saved parts, but new audiobook requests are blocked.',
    });
  }
  if (!flags.freeTierConfirmed) {
    throw new AudiobookApiError({
      kind: 'free_tier_unconfirmed',
      message: 'Free Tier is not confirmed for this build. Verify the project has no paid billing in AI Studio and build with READLATE_FREE_TIER_CONFIRMED=true.',
    });
  }
  return process.env.GEMINI_API_KEY as string;
};

const TRANSLATION_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          translation: { type: 'string' },
        },
        required: ['id', 'translation'],
      },
    },
  },
  required: ['items'],
};

export class GeminiAudiobookProvider implements AudiobookProvider {
  private client: GoogleGenAI | null = null;

  private getClient(): GoogleGenAI {
    const apiKey = assertFreeTierAllowed();
    if (!this.client) {
      this.client = new GoogleGenAI({ apiKey });
    }
    return this.client;
  }

  async translateSentences(params: {
    sentences: SentenceSpan[];
    targetLanguageName: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<TranslatedSentence[]> {
    const client = this.getClient();
    const model = params.model ?? AUDIOBOOK_TRANSLATION_MODEL;
    const payload = params.sentences.map(s => ({ id: s.id, text: s.text }));

    try {
      const response = await client.models.generateContent({
        model,
        contents: [
          `Translate each sentence below into ${params.targetLanguageName}.`,
          'Preserve the exact numeric id for every sentence. Do not omit, merge, or split sentences.',
          'Return JSON matching the schema with natural spoken phrasing.',
          JSON.stringify(payload),
        ].join('\n\n'),
        config: {
          responseMimeType: 'application/json',
          responseJsonSchema: TRANSLATION_SCHEMA,
          abortSignal: params.signal,
        },
      });

      const finishReason = response.candidates?.[0]?.finishReason;
      return validateTranslationResponse(response.text, params.sentences, finishReason);
    } catch (error) {
      throw new AudiobookApiError(classifyGeminiError(error));
    }
  }

  async synthesizeSpeech(params: {
    text: string;
    voice: AudiobookVoice;
    model?: string;
    signal?: AbortSignal;
  }): Promise<TtsAudioResult> {
    const client = this.getClient();
    const model = params.model ?? AUDIOBOOK_TTS_MODEL;

    try {
      const response = await client.models.generateContent({
        model,
        contents: [{ parts: [{ text: params.text }] }],
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: params.voice },
            },
          },
          abortSignal: params.signal,
        },
      });

      const candidate = response.candidates?.[0];
      const finishReason = candidate?.finishReason;
      if (finishReason && BAD_FINISH_REASONS.has(finishReason)) {
        throw new AudiobookApiError({
          kind: 'invalid_response',
          message: `Audio generation stopped early (${finishReason}). Nothing was saved for this part.`,
        });
      }

      const inlineData = candidate?.content?.parts?.find(p => p.inlineData?.data)?.inlineData;
      if (!inlineData?.data) {
        throw new AudiobookApiError({
          kind: 'invalid_response',
          message: 'Gemini TTS returned no audio data.',
        });
      }

      return {
        bytes: base64ToArrayBuffer(inlineData.data),
        mimeType: inlineData.mimeType ?? 'audio/wav',
      };
    } catch (error) {
      throw new AudiobookApiError(classifyGeminiError(error));
    }
  }
}
