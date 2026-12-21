import type { LanguageCode } from '../languages';
import type { AudiobookMode, AudiobookVoice, BilingualTtsStrategy } from './types';

export interface TranslationKeyParams {
  bookId: string;
  contentHash: string;
  startOffset: number;
  endOffset: number;
  targetLanguage: LanguageCode;
  translationModel: string;
  pipelineVersion: number;
}

export interface AudioKeyParams {
  bookId: string;
  contentHash: string;
  startOffset: number;
  endOffset: number;
  mode: AudiobookMode;
  targetLanguage: LanguageCode;
  translationModel?: string;
  ttsModel: string;
  voice: AudiobookVoice;
  ttsStrategy: BilingualTtsStrategy;
  pauseMs: number;
  pipelineVersion: number;
}

export const buildTranslationCacheKey = (p: TranslationKeyParams): string =>
  [
    'tr',
    p.pipelineVersion,
    p.bookId,
    p.contentHash,
    `${p.startOffset}-${p.endOffset}`,
    p.targetLanguage,
    p.translationModel,
  ].join(':');

export const buildAudioCacheKey = (p: AudioKeyParams): string =>
  [
    'au',
    p.pipelineVersion,
    p.bookId,
    p.contentHash,
    `${p.startOffset}-${p.endOffset}`,
    p.mode,
    p.mode === 'original' ? 'src' : p.targetLanguage,
    p.mode === 'original' ? 'notr' : (p.translationModel ?? 'default'),
    p.ttsModel,
    p.voice,
    p.mode === 'bilingual' ? p.ttsStrategy : 'single',
    p.mode === 'bilingual' ? p.pauseMs : 0,
  ].join(':');

export const buildJobId = (p: AudioKeyParams): string =>
  [
    'job',
    p.pipelineVersion,
    p.bookId,
    p.contentHash,
    `${p.startOffset}-${p.endOffset}`,
    p.mode,
    p.mode === 'original' ? 'src' : p.targetLanguage,
    p.mode === 'original' ? 'notr' : (p.translationModel ?? 'default'),
    p.ttsModel,
    p.voice,
    p.mode === 'bilingual' ? p.ttsStrategy : 'single',
    p.mode === 'bilingual' ? p.pauseMs : 0,
  ].join(':');
