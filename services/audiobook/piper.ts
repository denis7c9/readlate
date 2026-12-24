import { AudiobookApiError, validateTranslationResponse, type TtsAudioResult } from './geminiClient';
import type { AudiobookConfig, LocalTranslation, PiperVoices, SentenceSpan } from './types';

const BASE = 'http://127.0.0.1:8765';
export const DEFAULT_PIPER_VOICES: PiperVoices = {
  original: 'en_US-lessac-medium',
  translation: 'ru_RU-irina-medium',
};

export function needsGemini(config: AudiobookConfig) {
  return !config.piper || (config.mode !== 'original' && !config.localTranslation);
}

export function activeVoices(config: AudiobookConfig): string[] {
  if (!config.piper) return [config.voice];
  const { original, translation } = config.piper;
  if (config.mode === 'original') return [original];
  if (config.mode === 'translation') return [translation];
  return [original, translation];
}

async function request(path: string, init: RequestInit) {
  const timeout = AbortSignal.timeout(path === '/translate' ? 370000 : path === '/voices' ? 15000 : 120000);
  try {
    const response = await fetch(BASE + path, {
      ...init, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    if (response.ok) return response;
    if (path === '/translate') {
      const messages: Record<number, string> = {
        404: 'Selected model is missing. Run ollama pull for this model, then resume.',
        409: 'Ollama is finishing another translation. Wait a moment and resume.',
        502: 'Ollama returned an incomplete translation. Resume or choose another model.',
        503: 'Ollama is unavailable. Start Ollama on this computer and resume.',
      };
      throw new AudiobookApiError({
        kind: 'model_error',
        message: messages[response.status] ?? 'Local translation failed. Restart npm run piper and check Ollama.',
      });
    }
    if (response.status === 500) {
      throw new AudiobookApiError({ kind: 'model_error', message: 'Piper could not synthesize this text. Check the voice files or try a shorter excerpt.' });
    }
  } catch (error) {
    if (error instanceof AudiobookApiError) throw error;
    // Network failures and blocked loopback requests have the same recovery path.
  }
  throw new AudiobookApiError({
    kind: 'network',
    message: 'Piper unavailable. Run npm run piper on this computer, allow local network access and try again.',
  });
}

export async function listPiperVoices(signal?: AbortSignal): Promise<string[]> {
  const response = await request('/voices', { signal });
  const voices: unknown = await response.json().catch(() => null);
  if (!Array.isArray(voices) || !voices.length ||
      !voices.every(v => typeof v === 'string' && /^[a-z]{2,3}_[A-Z]{2}-[a-zA-Z0-9_]+-[a-z_]+$/.test(v))) {
    throw new AudiobookApiError({ kind: 'invalid_response', message: 'Piper returned no usable voices.' });
  }
  return voices;
}

export async function checkPiper(config: AudiobookConfig, signal: AbortSignal) {
  const voices = await listPiperVoices(signal);
  if (activeVoices(config).some(name => !voices.includes(name)) ||
      (config.mode !== 'original' && !config.piper?.translation.startsWith(config.targetLanguage + '_'))) {
    throw new AudiobookApiError({
      kind: 'model_error',
      message: 'Selected Piper voice is missing or does not match the translation language. Check installed voices.',
    });
  }
}

export async function speakWithPiper(text: string, voice: string, signal: AbortSignal): Promise<TtsAudioResult> {
  const response = await request('/synthesize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice }), signal,
  });
  return { bytes: await response.arrayBuffer(), mimeType: 'audio/wav' };
}

export const LOCAL_BATCH_SIZE = 8;

export async function translateLocally(
  settings: LocalTranslation,
  language: string,
  sentences: SentenceSpan[],
  signal: AbortSignal,
) {
  const response = await request('/translate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...settings, language, sentences: sentences.map(({ id, text }) => ({ id, text })) }),
    signal,
  });
  return validateTranslationResponse(await response.text(), sentences);
}
