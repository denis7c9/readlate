import type { LanguageCode } from '../languages';
import type { PdfPageRange } from '../../types';

export type AudiobookMode = 'bilingual' | 'translation' | 'original';

export type BilingualTtsStrategy = 'batched' | 'per-segment';

export type AudiobookVoice = 'Puck' | 'Kore' | 'Charon' | 'Fenrir' | 'Aoede';

export type RangePrecision = 'exact' | 'approximate' | 'none';

export type SelectionSource = 'pages' | 'text-slice' | 'selection' | 'from-here';

export interface BookPageIndex {
  precision: RangePrecision;
  pages: PdfPageRange[];
  pageCount: number;
}

export interface TextRangeSelection {
  source: SelectionSource;
  startPage?: number; // 1-indexed inclusive
  endPage?: number; // 1-indexed inclusive
  startOffset: number; // inclusive character offset in book.content
  endOffset: number; // exclusive character offset in book.content
  precision: RangePrecision;
}

export interface SentenceSpan {
  id: number;
  text: string;
  startOffset: number; // relative to book.content
  endOffset: number; // relative to book.content
  wordCount: number;
}

export interface AudiobookPartPlan {
  index: number; // 0-indexed within range
  partNumber: number; // 1-indexed for display & filenames
  startOffset: number;
  endOffset: number;
  startPage?: number;
  endPage?: number;
  text: string;
  wordCount: number;
  charCount: number;
  sentences: SentenceSpan[];
  estimatedSeconds: number;
}

export interface TranslatedSentence {
  id: number;
  translation: string;
}

export interface PartTranslationRecord {
  key: string; // translation cache key (excludes voice & ttsStrategy)
  bookId: string;
  contentHash: string;
  startOffset: number;
  endOffset: number;
  targetLanguage: LanguageCode;
  translationModel: string;
  pipelineVersion: number;
  items: TranslatedSentence[];
  createdAt: number;
}

export interface PartAudioSegment {
  sentenceId: number;
  kind: 'original' | 'translation';
  mimeType: string;
  sampleRate: number;
  channels: number;
  pcmBytes: ArrayBuffer; // normalized 16-bit LE mono PCM at target sample rate
}

export interface PartAudioRecord {
  key: string; // audio cache key (includes voice, ttsModel, ttsStrategy, mode, pauseMs)
  bookId: string;
  translationKey: string | null;
  contentHash: string;
  startOffset: number;
  endOffset: number;
  mode: AudiobookMode;
  targetLanguage: LanguageCode;
  ttsModel: string;
  voice: string;
  ttsStrategy: BilingualTtsStrategy;
  pauseMs: number;
  pipelineVersion: number;
  sampleRate: number;
  channels: number;
  durationSec: number;
  /** Encoded MP3 blob for this single part (for immediate playback & Download part). */
  mp3Blob: Blob;
  /** Optional partial per-segment progress when ttsStrategy === 'per-segment' stops mid-part (e.g. 429). */
  complete: boolean;
  segments?: PartAudioSegment[];
  createdAt: number;
}

export type JobStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'rate_limited'
  | 'error'
  | 'completed';

export type JobErrorKind =
  | 'missing_key'
  | 'free_tier_unconfirmed'
  | 'rate_limit_daily'
  | 'rate_limit_minute'
  | 'rate_limit_unknown'
  | 'forbidden'
  | 'network'
  | 'model_error'
  | 'storage_full'
  | 'storage_unavailable'
  | 'invalid_response'
  | 'invalid_audio'
  | 'encoding_error'
  | 'empty_text'
  | 'busy_other_tab';

export interface AudiobookJobError {
  kind: JobErrorKind;
  message: string;
  retryAt?: number; // epoch ms when known from API or daily PT midnight estimate
  retryAfterSeconds?: number;
}

export interface LocalTranslation {
  model: 'qwen3:8b' | 'qwen3:14b' | 'gpt-oss:20b';
  style: 'natural' | 'literal' | 'literary';
}

export interface AudiobookJobState {
  localTranslation?: LocalTranslation;
  translationProgress?: { done: number; total: number };
  piper?: PiperVoices;
  id: string;
  bookId: string;
  range: TextRangeSelection;
  mode: AudiobookMode;
  targetLanguage: LanguageCode;
  translationModel: string;
  ttsModel: string;
  voice: AudiobookVoice;
  ttsStrategy: BilingualTtsStrategy;
  pauseMs: number;
  pipelineVersion: number;
  contentHash: string;
  totalParts: number;
  completedParts: number;
  partNumbersReady: number[]; // contiguous or all ready 1-indexed part numbers
  translationCallsMade: number;
  ttsCallsMade: number;
  status: JobStatus;
  lastError?: AudiobookJobError;
  currentPartNumber?: number;
  currentPhase?: 'translating' | 'synthesizing' | 'encoding';
  playbackPartNumber?: number;
  playbackTimeSec?: number;
  updatedAt: number;
}

export interface BookAudioProgressRecord {
  bookId: string;
  lastCompletedEndOffset: number;
  lastCompletedEndPage?: number;
  playbackJobId?: string;
  playbackPartNumber?: number;
  playbackTimeSec?: number;
  updatedAt: number;
}

export interface PiperVoices {
  original: string;
  translation: string;
}

export interface AudiobookConfig {
  localTranslation?: LocalTranslation;
  piper?: PiperVoices;
  mode: AudiobookMode;
  targetLanguage: LanguageCode;
  voice: AudiobookVoice;
  ttsStrategy: BilingualTtsStrategy;
  pauseMs: number;
}

export interface QuotaEstimate {
  partCount: number;
  translationCalls: number;
  ttsCalls: number;
  totalCalls: number;
  totalWords: number;
  estimatedMinutes: number;
}

export interface NormalizedPcm {
  samples: Int16Array; // mono 16-bit LE PCM
  sampleRate: number;
  channels: 1;
  durationSec: number;
}
