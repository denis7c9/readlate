import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Book } from '../types';
import { LANGUAGES, LanguageCode, isLanguageCode } from '../services/languages';
import {
  AI_STUDIO_KEYS_URL,
  AI_STUDIO_RATE_LIMITS_URL,
  AUDIOBOOK_DEFAULT_MAX_PAGES,
  AUDIOBOOK_DEFAULT_PAUSE_MS,
  AUDIOBOOK_MP3_KBPS,
  AUDIOBOOK_TARGET_SAMPLE_RATE,
  AUDIOBOOK_TRANSLATION_MODEL,
  AUDIOBOOK_TTS_MODEL,
  AUDIOBOOK_VOICES,
  DEFAULT_AUDIOBOOK_VOICE,
  getBuildEnvFlags,
} from '../services/audiobook/config';
import {
  buildBookPageIndex,
  countEmptyPagesInRange,
  getRangePreview,
  hashText,
  InitialSelectionHint,
  resolveInitialSelection,
  selectPageRange,
  suggestAfterContents,
  suggestDefaultRange,
  validatePageRangeInput,
  validateSliceRangeInput,
} from '../services/audiobook/textRanges';
import { activeVoices, DEFAULT_PIPER_VOICES, listPiperVoices, LOCAL_BATCH_SIZE, needsGemini } from '../services/audiobook/piper';
import { estimateQuota, planAudiobookParts } from '../services/audiobook/chunker';
import { buildAudiobookFilename, formatDuration } from '../services/audiobook/audioNormalize';
import {
  deleteBookAudioCache,
  getDefaultAudiobookStore,
  type AudiobookStore,
} from '../services/audiobook/db';
import {
  AudiobookProvider,
  GeminiAudiobookProvider,
} from '../services/audiobook/geminiClient';
import {
  decodeAudioBlobToPcm,
  encodePartsStreamToMp3,
  encodePcmToMp3,
  triggerBlobDownload,
} from '../services/audiobook/mp3Export';
import {
  AudiobookQueueRunner,
  getContiguousReadyPartNumbers,
  getJobIdForPlan,
  normalizeRestoredJobState,
  scanReadyParts,
} from '../services/audiobook/queue';
import type {
  AudiobookConfig,
  AudiobookJobState,
  AudiobookMode,
  AudiobookVoice,
  BilingualTtsStrategy,
  PartAudioRecord,
  PiperVoices,
  LocalTranslation,
  SelectionSource,
  TextRangeSelection,
} from '../services/audiobook/types';

export interface AudiobookPanelProps {
  book: Book;
  targetLanguage: LanguageCode;
  onChangeTargetLanguage?: (code: LanguageCode) => void;
  isDarkMode: boolean;
  initialSelection?: InitialSelectionHint;
  onClose: () => void;
  /** Optional dependency injection hooks for tests. */
  storeOverride?: AudiobookStore;
  providerOverride?: AudiobookProvider;
  encodePartOverride?: (samples: Int16Array, sampleRate: number, kbps: number) => Promise<{ blob: Blob; durationSec: number }>;
  envFlagsOverride?: { apiKeyPresent: boolean; freeTierConfirmed: boolean };
}

const formatRetryTime = (epochMs: number): string => {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toLocaleString();
  }
};

const getFocusableElements = (root: HTMLElement): HTMLElement[] =>
  Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), audio[controls], [tabindex]:not([tabindex="-1"])',
    ),
  ).filter(el => el.offsetParent !== null || el === document.activeElement);

const AudiobookPanel: React.FC<AudiobookPanelProps> = ({
  book,
  targetLanguage,
  onChangeTargetLanguage,
  isDarkMode,
  initialSelection,
  onClose,
  storeOverride,
  providerOverride,
  encodePartOverride,
  envFlagsOverride,
}) => {
  const store = useMemo(() => storeOverride ?? getDefaultAudiobookStore(), [storeOverride]);
  const provider = useMemo(() => providerOverride ?? new GeminiAudiobookProvider(), [providerOverride]);
  const envFlags = useMemo(() => envFlagsOverride ?? getBuildEnvFlags(), [envFlagsOverride]);
  const pageIndex = useMemo(() => buildBookPageIndex(book), [book]);
  const afterContents = useMemo(() => suggestAfterContents(book.content, pageIndex), [book.content, pageIndex]);
  const contentHash = useMemo(() => hashText(book.content), [book.content]);

  const initialSelectionResult = useMemo(
    () => (initialSelection?.text.trim() ? resolveInitialSelection(book.content, pageIndex, initialSelection) : null),
    [book.content, pageIndex, initialSelection],
  );

  const [mode, setMode] = useState<AudiobookMode>('bilingual');
  const [localSpeech, setLocalSpeech] = useState(false);
  const [translator, setTranslator] = useState<LocalTranslation>();
  const localTranslation = localSpeech && mode !== 'original' ? translator : undefined;
  const [localVoices, setLocalVoices] = useState<PiperVoices>(DEFAULT_PIPER_VOICES);
  const [installed, setInstalled] = useState<string[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState(false);
  const [voice, setVoice] = useState<AudiobookVoice>(DEFAULT_AUDIOBOOK_VOICE);
  const [ttsStrategy, setTtsStrategy] = useState<BilingualTtsStrategy>('batched');
  // Keep language in local state so restoring an unfinished job always preserves its
  // saved language even when the library's global targetLanguage changed meanwhile.
  const [language, setLanguage] = useState<LanguageCode>(targetLanguage);

  const hasPages = pageIndex.pageCount > 0;
  const [selectionSource, setSelectionSource] = useState<SelectionSource>(() => {
    if (initialSelectionResult?.selection) return initialSelectionResult.selection.source;
    return hasPages ? 'pages' : 'text-slice';
  });

  const [range, setRange] = useState<TextRangeSelection>(() => {
    if (initialSelectionResult?.selection) return initialSelectionResult.selection;
    return suggestDefaultRange(book.content, pageIndex, 0, undefined, AUDIOBOOK_DEFAULT_MAX_PAGES);
  });
  const [pageStartInput, setPageStartInput] = useState<string>(String(range.startPage ?? 1));
  const [pageEndInput, setPageEndInput] = useState<string>(
    String(range.endPage ?? Math.min(AUDIOBOOK_DEFAULT_MAX_PAGES, Math.max(1, pageIndex.pageCount))),
  );
  const [sliceStartInput, setSliceStartInput] = useState<string>(String(range.startOffset));
  const [sliceEndInput, setSliceEndInput] = useState<string>(String(range.endOffset));
  const [rangeError, setRangeError] = useState<string | null>(initialSelectionResult?.error ?? null);

  const [jobState, setJobState] = useState<AudiobookJobState | null>(null);
  const [savedJobs, setSavedJobs] = useState<AudiobookJobState[]>([]);
  const [readyAudio, setReadyAudio] = useState<Map<number, PartAudioRecord>>(() => new Map());
  const [partialSegmentsCount, setPartialSegmentsCount] = useState<number>(0);
  const [hasAnyCachedData, setHasAnyCachedData] = useState<boolean>(false);
  const [selectedPartNumber, setSelectedPartNumber] = useState<number>(1);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [lastCompletedEnd, setLastCompletedEnd] = useState<{ offset: number; page?: number } | null>(null);
  const [hasLoadedProgress, setHasLoadedProgress] = useState(false);
  const [isSyncingCache, setIsSyncingCache] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [runnerEpoch, setRunnerEpoch] = useState(0);

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const audioElRef = useRef<HTMLAudioElement>(null);
  const runnerRef = useRef<AudiobookQueueRunner | null>(null);
  const scanSeqRef = useRef(0);
  const generationSeqRef = useRef(0);
  const activeJobIdRef = useRef<string>('');
  const pendingSeekRef = useRef<{ jobId: string; partNumber: number; timeSec: number } | null>(null);
  const savedPlaybackRef = useRef<{ jobId: string; partNumber: number; timeSec: number } | null>(null);
  const autoAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shouldAutoPlayRef = useRef(false);
  const activeUrlKeyRef = useRef<string | null>(null);
  const activeUrlRef = useRef<string | null>(null);
  const deletedFlagRef = useRef(false);

  const available = installed ?? Object.values(DEFAULT_PIPER_VOICES);
  const translationVoices = available.filter(v => v.startsWith(language + '_'));
  const translatedVoice = localVoices.translation.startsWith(language + '_')
    ? localVoices.translation : translationVoices[0] ?? '';

  const checkVoices = async () => {
    setChecking(true);
    setCheckError(false);
    try {
      setInstalled(await listPiperVoices());
    } catch {
      setCheckError(true);
    } finally {
      setChecking(false);
    }
  };

  const config: AudiobookConfig = useMemo(() => ({
    mode,
    targetLanguage: language,
    voice,
    localTranslation,
    piper: localSpeech ? { original: localVoices.original, translation: translatedVoice } : undefined,
    ttsStrategy: localSpeech ? 'per-segment' : ttsStrategy,
    pauseMs: AUDIOBOOK_DEFAULT_PAUSE_MS,
  }), [mode, language, voice, localSpeech, localTranslation, localVoices.original, translatedVoice, ttsStrategy]);

  const activeJobId = useMemo(
    () => getJobIdForPlan(book.id, contentHash, range, config),
    [book.id, contentHash, range, config],
  );
  activeJobIdRef.current = activeJobId;

  const parts = useMemo(
    () => (rangeError ? [] : planAudiobookParts(book.content, range, pageIndex, { mode, pauseMs: AUDIOBOOK_DEFAULT_PAUSE_MS })),
    [book.content, range, pageIndex, mode, rangeError],
  );
  const preview = useMemo(() => getRangePreview(book.content, range), [book.content, range]);
  const estimate = useMemo(() => estimateQuota(parts, mode, config.ttsStrategy), [parts, mode, config.ttsStrategy]);
  const translationCalls = localTranslation
    ? parts.reduce((total, part) => total + Math.ceil(part.sentences.length / LOCAL_BATCH_SIZE), 0)
    : estimate.translationCalls;
  const emptyPagesCount = useMemo(
    () => (!rangeError ? countEmptyPagesInRange(book.content, pageIndex, range.startPage, range.endPage) : 0),
    [book.content, pageIndex, range, rangeError],
  );

  // Close safely on Escape, trap focus inside modal, and set initial focus.
  useEffect(() => {
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        runnerRef.current?.pause();
        onClose();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      if (autoAdvanceTimerRef.current) clearTimeout(autoAdvanceTimerRef.current);
    };
  }, [onClose]);

  const cancelPendingAutoAdvance = () => {
    if (autoAdvanceTimerRef.current) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
    shouldAutoPlayRef.current = false;
  };

  const applyRange = (selected: TextRangeSelection) => {
    setSelectionSource(selected.source);
    setRangeError(null);
    setRange(selected);
    setSliceStartInput(String(selected.startOffset));
    setSliceEndInput(String(selected.endOffset));
    if (selected.startPage !== undefined) setPageStartInput(String(selected.startPage));
    if (selected.endPage !== undefined) setPageEndInput(String(selected.endPage));
  };

  const applySavedJobSelection = (job: AudiobookJobState) => {
    cancelPendingAutoAdvance();
    generationSeqRef.current += 1;
    setRunnerEpoch(e => e + 1);
    setMode(job.mode);
    setVoice(job.voice);
    setLocalSpeech(Boolean(job.piper));
    setTranslator(job.localTranslation);
    if (job.piper) setLocalVoices(job.piper);
    if (!job.piper) setTtsStrategy(job.ttsStrategy);
    setLanguage(job.targetLanguage);
    applyRange(job.range);
    setJobState(normalizeRestoredJobState(job));
    if (savedPlaybackRef.current && savedPlaybackRef.current.jobId === job.id) {
      setSelectedPartNumber(savedPlaybackRef.current.partNumber);
      pendingSeekRef.current = { ...savedPlaybackRef.current };
    } else {
      pendingSeekRef.current = null;
    }
  };

  // On open, restore unfinished job (if any) and independent audio progress (ZERO API calls).
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [jobs, progress, hasData] = await Promise.all([
          store.listJobsByBook(book.id),
          store.getBookProgress(book.id),
          store.hasBookData(book.id),
        ]);
        if (!active) return;

        const normalizedJobs = jobs.map(normalizeRestoredJobState);
        setSavedJobs(normalizedJobs);
        setHasAnyCachedData(hasData);
        // Continue a local book with the same voices and privacy choice, including
        // a new excerpt opened directly from the reader.
        const latest = normalizedJobs[0];
        if (latest?.piper) {
          setLocalSpeech(true);
          setLocalVoices(latest.piper);
          setTranslator(latest.localTranslation);
          setMode(latest.mode);
          setLanguage(latest.targetLanguage);
        }

        if (progress) {
          setLastCompletedEnd({
            offset: progress.lastCompletedEndOffset,
            page: progress.lastCompletedEndPage,
          });
          if (progress.playbackJobId && progress.playbackPartNumber && progress.playbackTimeSec && progress.playbackTimeSec > 0) {
            savedPlaybackRef.current = {
              jobId: progress.playbackJobId,
              partNumber: progress.playbackPartNumber,
              timeSec: progress.playbackTimeSec,
            };
          }
        }

        if (!initialSelection?.text.trim()) {
          // Prefer restoring the most recent unfinished job so Resume works immediately after reload,
          // including its exact saved language even if the library's global language changed.
          const unfinished = normalizedJobs.find(j => j.status !== 'completed');
          const finishedBook = normalizedJobs.find(j => (j.piper || j.range.source === 'from-here') &&
            j.range.endOffset === progress?.lastCompletedEndOffset &&
            (j.range.endPage === pageIndex.pageCount || j.range.endOffset === book.content.length));
          const restored = unfinished ?? finishedBook;
          if (restored) {
            applySavedJobSelection(restored);
          } else if (progress && progress.lastCompletedEndOffset > 0) {
            const suggested = suggestDefaultRange(
              book.content,
              pageIndex,
              progress.lastCompletedEndOffset,
              progress.lastCompletedEndPage,
              AUDIOBOOK_DEFAULT_MAX_PAGES,
            );
            applyRange(suggested);
          }
        }
      } catch {
        if (active) {
          setStorageError('Browser storage (IndexedDB) is unavailable. Saved audio cannot be loaded or persisted.');
        }
      } finally {
        if (active) setHasLoadedProgress(true);
      }
    })();
    return () => { active = false; };
    // Run only when opening panel for a book.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id, store]);

  // Refresh cached parts and restored job state when range/config changes (ZERO API calls).
  useEffect(() => {
    if (!hasLoadedProgress || rangeError) return;
    const seq = ++scanSeqRef.current;
    const expectedJobId = getJobIdForPlan(book.id, contentHash, range, config);
    setIsSyncingCache(true);
    void (async () => {
      try {
        const [{ ready, partialSegmentsCount: partialCount }, storedJob] = await Promise.all([
          scanReadyParts(store, book.id, contentHash, parts, config),
          store.getJob(expectedJobId),
        ]);
        if (seq !== scanSeqRef.current || activeJobIdRef.current !== expectedJobId) return;
        setReadyAudio(ready);
        setPartialSegmentsCount(partialCount);
        if (ready.size > 0 || partialCount > 0) setHasAnyCachedData(true);

        if (storedJob) {
          const normalized = normalizeRestoredJobState(storedJob);
          normalized.partNumbersReady = [...ready.keys()].sort((a, b) => a - b);
          normalized.completedParts = ready.size;
          setJobState(normalized);
        } else {
          setJobState(null);
        }
        if (savedPlaybackRef.current && savedPlaybackRef.current.jobId === expectedJobId && ready.has(savedPlaybackRef.current.partNumber)) {
          setSelectedPartNumber(savedPlaybackRef.current.partNumber);
          pendingSeekRef.current = { ...savedPlaybackRef.current };
        } else if (ready.size > 0) {
          const firstReady = [...ready.keys()].sort((a, b) => a - b)[0];
          setSelectedPartNumber(prev => (ready.has(prev) ? prev : firstReady));
        }
      } catch {
        if (seq === scanSeqRef.current) {
          setStorageError('Failed to read cached audio from IndexedDB.');
        }
      } finally {
        if (seq === scanSeqRef.current) {
          setIsSyncingCache(false);
        }
      }
    })();
  }, [hasLoadedProgress, store, book.id, contentHash, parts, config, range, rangeError]);

  // Build queue runner instance cleanly; recreates cleanly after Delete audio / job switch.
  useEffect(() => {
    deletedFlagRef.current = false;
    const runnerGen = generationSeqRef.current;
    const runnerJobId = activeJobId;
    runnerRef.current = new AudiobookQueueRunner({
      store,
      provider,
      encodePart: encodePartOverride ?? encodePcmToMp3,
      getEnvFlags: () => envFlags,
      onStateChange: next => {
        if (
          deletedFlagRef.current
          || runnerGen !== generationSeqRef.current
          || activeJobIdRef.current !== runnerJobId
          || next.id !== runnerJobId
        ) {
          return;
        }
        setJobState(next);
        // Fetch only the newly completed part record instead of rescanning everything.
        const addedPart = next.partNumbersReady[next.partNumbersReady.length - 1];
        if (addedPart !== undefined && next.completedParts > 0) {
          const partPlan = parts.find(p => p.partNumber === addedPart);
          if (partPlan) {
            void scanReadyParts(store, book.id, contentHash, [partPlan], config)
              .then(({ ready }) => {
                if (
                  deletedFlagRef.current
                  || runnerGen !== generationSeqRef.current
                  || activeJobIdRef.current !== runnerJobId
                ) {
                  return;
                }
                const rec = ready.get(addedPart);
                if (!rec) return;
                setReadyAudio(prev => {
                  if (prev.get(addedPart)?.key === rec.key && prev.get(addedPart)?.createdAt === rec.createdAt) {
                    return prev;
                  }
                  const nextMap = new Map(prev);
                  nextMap.set(addedPart, rec);
                  return nextMap;
                });
                setHasAnyCachedData(true);
              })
              .catch(() => {
                if (!deletedFlagRef.current && runnerGen === generationSeqRef.current) {
                  setStorageError('Failed to read newly saved audio from IndexedDB.');
                }
              });
          }
        }
      },
    });
    return () => {
      runnerRef.current?.pause();
    };
  }, [store, provider, encodePartOverride, envFlags, book.id, contentHash, parts, config, activeJobId, runnerEpoch]);

  // Stable object URL tied strictly to the active record's cache key (never recreated on unrelated emits).
  const activePartRecord = readyAudio.get(selectedPartNumber);
  const activeRecordKey = activePartRecord && activePartRecord.mp3Blob.size > 0
    ? `${activePartRecord.key}:${activePartRecord.createdAt}`
    : null;

  if (activeRecordKey !== activeUrlKeyRef.current) {
    if (activeUrlRef.current) {
      URL.revokeObjectURL(activeUrlRef.current);
      activeUrlRef.current = null;
    }
    activeUrlKeyRef.current = activeRecordKey;
    if (activePartRecord && activeRecordKey) {
      activeUrlRef.current = URL.createObjectURL(activePartRecord.mp3Blob);
    }
  }
  const activeAudioUrl = activeUrlRef.current;

  useEffect(() => () => {
    if (activeUrlRef.current) {
      URL.revokeObjectURL(activeUrlRef.current);
      activeUrlRef.current = null;
      activeUrlKeyRef.current = null;
    }
  }, []);

  const isRunning = jobState?.status === 'running';

  const applyPageRange = (startRaw: string, endRaw: string) => {
    setPageStartInput(startRaw);
    setPageEndInput(endRaw);
    const validated = validatePageRangeInput(pageIndex, startRaw, endRaw, AUDIOBOOK_DEFAULT_MAX_PAGES);
    if (!validated.valid) {
      setRangeError(validated.error);
      return;
    }
    setRangeError(null);
    setRange(validated.selection);
  };

  const applySliceRange = (startRaw: string, endRaw: string) => {
    setSliceStartInput(startRaw);
    setSliceEndInput(endRaw);
    const validated = validateSliceRangeInput(book.content.length, pageIndex, startRaw, endRaw);
    if (!validated.valid) {
      setRangeError(validated.error);
      return;
    }
    setRangeError(null);
    setRange(validated.selection);
  };

  const selectBatch = (nextStart: number) => {
    if (!hasPages || isRunning || nextStart > pageIndex.pageCount) return;
    const nextEnd = Math.min(pageIndex.pageCount, nextStart + AUDIOBOOK_DEFAULT_MAX_PAGES - 1);
    const next = selectPageRange(pageIndex, nextStart, nextEnd);
    if (next) applyRange(next);
  };

  const handleLanguageChange = (nextCode: LanguageCode) => {
    setLanguage(nextCode);
    onChangeTargetLanguage?.(nextCode);
  };

  const runQueue = async (maxPartsToPrepare?: number) => {
    const runner = runnerRef.current;
    if (!runner || runner.running || !hasLoadedProgress || isSyncingCache || isDeleting || rangeError || storageError) return;
    deletedFlagRef.current = false;
    const myGen = generationSeqRef.current;
    const myJobId = activeJobId;
    setCacheNotice(null);
    setExportError(null);
    setStorageError(null);
    const finalState = await runner.run({
      bookId: book.id,
      contentHash,
      range,
      parts,
      config,
      existingJob: jobState && jobState.id === myJobId ? jobState : undefined,
      maxPartsToPrepare,
    });
    if (deletedFlagRef.current || myGen !== generationSeqRef.current || activeJobIdRef.current !== myJobId) return;
    setJobState(finalState);
    try {
      const [{ ready, partialSegmentsCount: partialCount }, updatedProgress, updatedJobs] = await Promise.all([
        scanReadyParts(store, book.id, contentHash, parts, config),
        store.getBookProgress(book.id),
        store.listJobsByBook(book.id),
      ]);
      if (deletedFlagRef.current || myGen !== generationSeqRef.current || activeJobIdRef.current !== myJobId) return;
      setReadyAudio(ready);
      setPartialSegmentsCount(partialCount);
      setSavedJobs(updatedJobs.map(normalizeRestoredJobState));
      if (ready.size > 0 || partialCount > 0) setHasAnyCachedData(true);
      if (ready.size > 0) {
        const firstReady = [...ready.keys()].sort((a, b) => a - b)[0];
        setSelectedPartNumber(prev => (ready.has(prev) ? prev : firstReady));
      }
      if (updatedProgress) {
        setLastCompletedEnd({
          offset: updatedProgress.lastCompletedEndOffset,
          page: updatedProgress.lastCompletedEndPage,
        });
      }
    } catch {
      // Queue already surfaced any storage errors via finalState.lastError.
    }
  };

  const handlePause = () => {
    runnerRef.current?.pause();
  };

  const readyPartNumbers = useMemo(
    () => [...readyAudio.keys()].sort((a, b) => a - b),
    [readyAudio],
  );
  const contiguousReady = useMemo(
    () => getContiguousReadyPartNumbers(readyPartNumbers, parts.length),
    [readyPartNumbers, parts.length],
  );

  const handleDownloadPart = (partNumber: number) => {
    const record = readyAudio.get(partNumber);
    if (!record) return;
    const filename = buildAudiobookFilename(book.title, mode, [partNumber], parts.length);
    triggerBlobDownload(record.mp3Blob, filename);
  };

  const handleDownloadMerged = async () => {
    if (contiguousReady.length === 0 || isExporting) return;
    setIsExporting(true);
    setExportError(null);
    setExportProgress(`Preparing ${contiguousReady.length} part(s)…`);
    try {
      if (contiguousReady.length === 1) {
        handleDownloadPart(contiguousReady[0]);
        setExportProgress(null);
        return;
      }
      const { blob } = await encodePartsStreamToMp3(
        contiguousReady.length,
        async idx => {
          const partNo = contiguousReady[idx];
          const record = readyAudio.get(partNo);
          if (!record) throw new Error(`Part ${partNo} is missing from cache.`);
          return decodeAudioBlobToPcm(record.mp3Blob, AUDIOBOOK_TARGET_SAMPLE_RATE);
        },
        {
          sampleRate: AUDIOBOOK_TARGET_SAMPLE_RATE,
          kbps: AUDIOBOOK_MP3_KBPS,
          // Single inter-part pause (per-segment no longer appends trailing silence).
          interPartPauseMs: mode === 'bilingual' ? AUDIOBOOK_DEFAULT_PAUSE_MS : 350,
          onProgress: (done, total) => setExportProgress(`Encoding MP3: ${done} / ${total} parts…`),
        },
      );
      const filename = buildAudiobookFilename(book.title, mode, contiguousReady, parts.length);
      triggerBlobDownload(blob, filename);
      setExportProgress(null);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Failed to export MP3.');
      setExportProgress(null);
    } finally {
      setIsExporting(false);
    }
  };

  const handleDeleteAudio = async () => {
    if (isRunning || isDeleting) return;
    if (!confirm('Delete all cached audio and translations for this book? The book itself will be kept.')) return;
    setIsDeleting(true);
    deletedFlagRef.current = true;
    generationSeqRef.current += 1;
    scanSeqRef.current += 1;
    cancelPendingAutoAdvance();
    runnerRef.current?.pause();
    try {
      await store.deleteByBook(book.id);
      if (!storeOverride) await deleteBookAudioCache(book.id);
      savedPlaybackRef.current = null;
      pendingSeekRef.current = null;
      setReadyAudio(new Map());
      setPartialSegmentsCount(0);
      setHasAnyCachedData(false);
      setSavedJobs([]);
      setJobState(null);
      setLastCompletedEnd(null);
      setCacheNotice('Cached audio deleted. Your book and reading progress were kept.');
    } catch {
      setStorageError('Failed to clear cached audio in browser storage.');
    } finally {
      deletedFlagRef.current = false;
      setIsDeleting(false);
      // Recreate runner with updated generation epoch so subsequent runs show Pause cleanly.
      setRunnerEpoch(e => e + 1);
    }
  };

  const handleLoadedMetadata = () => {
    const el = audioElRef.current;
    if (!el) return;
    const seek = pendingSeekRef.current;
    if (
      seek
      && seek.jobId === activeJobId
      && seek.partNumber === selectedPartNumber
      && seek.timeSec > 0
      && seek.timeSec < el.duration
    ) {
      el.currentTime = seek.timeSec;
      pendingSeekRef.current = null;
    }
    if (shouldAutoPlayRef.current) {
      shouldAutoPlayRef.current = false;
      void el.play().catch(() => undefined);
    }
  };

  const handlePlaybackTimeUpdate = () => {
    const el = audioElRef.current;
    if (!el) return;
    const t = el.currentTime;
    const jobId = activeJobId;
    // Persist playback position independently in BookAudioProgressRecord so it never races with job state.
    if (Math.floor(t) % 5 === 0 && t > 0) {
      savedPlaybackRef.current = { jobId, partNumber: selectedPartNumber, timeSec: t };
      void store.getBookProgress(book.id).then(prev =>
        store.putBookProgress({
          bookId: book.id,
          lastCompletedEndOffset: prev?.lastCompletedEndOffset ?? 0,
          lastCompletedEndPage: prev?.lastCompletedEndPage,
          playbackJobId: jobId,
          playbackPartNumber: selectedPartNumber,
          playbackTimeSec: t,
          updatedAt: Date.now(),
        }),
      ).catch(() => undefined);
    }
  };

  const handleAudioEnded = () => {
    const idx = readyPartNumbers.indexOf(selectedPartNumber);
    if (idx < 0 || idx + 1 >= readyPartNumbers.length) return;
    const nextPart = readyPartNumbers[idx + 1];
    if (nextPart !== selectedPartNumber + 1) return;
    cancelPendingAutoAdvance();
    const delayMs = mode === 'bilingual' ? AUDIOBOOK_DEFAULT_PAUSE_MS : 350;
    autoAdvanceTimerRef.current = setTimeout(() => {
      shouldAutoPlayRef.current = true;
      setSelectedPartNumber(nextPart);
    }, delayMs);
  };

  const controlsLocked = checking || isRunning || !hasLoadedProgress || isSyncingCache || isDeleting;
  const cloudRequired = needsGemini(config);
  const generationBlocked = cloudRequired && (!envFlags.apiKeyPresent || !envFlags.freeTierConfirmed);
  const missingVoice = localSpeech && activeVoices(config).some(v => !v || (installed && !installed.includes(v)));
  const canStartNewCalls = !missingVoice && !generationBlocked && !controlsLocked && !storageError && !rangeError && !preview.isEmpty && parts.length > 0;
  const hasReadyParts = readyPartNumbers.length > 0;
  const hasResumableWork = hasReadyParts || partialSegmentsCount > 0 || jobState?.status === 'rate_limited' || jobState?.status === 'paused' || jobState?.status === 'error';
  const allReady = parts.length > 0 && readyPartNumbers.length === parts.length;
  const isIncomplete = contiguousReady.length > 0 && contiguousReady.length < parts.length;
  const activePartPlan = parts.find(p => p.partNumber === selectedPartNumber);
  const selectedLanguageLabel = LANGUAGES.find(l => l.code === language)?.native ?? language;
  const readerRange = initialSelectionResult?.selection;
  const anchor = initialSelection?.startOffset;

  const panelBg = isDarkMode ? 'bg-slate-900 border-slate-700 text-slate-100' : 'bg-white border-slate-200 text-slate-900';
  const subBg = isDarkMode ? 'bg-slate-800/70 border-slate-700' : 'bg-slate-50 border-slate-200';
  const textSub = isDarkMode ? 'text-slate-400' : 'text-slate-600';
  const inputCls = isDarkMode
    ? 'bg-slate-950 border-slate-700 text-slate-100 rounded-md border px-2.5 py-1.5 text-sm max-w-full min-w-0'
    : 'bg-white border-slate-300 text-slate-900 rounded-md border px-2.5 py-1.5 text-sm max-w-full min-w-0';

  return (
    <div
      className="audiobook fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={`Listen to ${book.title}`}
    >
      <div
        ref={dialogRef}
        className={`relative w-full max-w-3xl max-h-[92vh] overflow-y-auto overflow-x-hidden rounded-2xl border shadow-2xl p-4 sm:p-6 ${panelBg}`}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-700/30 pb-4 mb-5">
          <div className="min-w-0 flex-1">
            <h2 className="text-lg sm:text-xl font-bold font-serif break-words">{book.title}</h2>
            <p className={`text-xs mt-1 ${textSub}`}>
              Audiobook
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={() => { runnerRef.current?.pause(); onClose(); }}
            aria-label="Close audiobook panel"
            className={`shrink-0 px-2.5 py-1.5 rounded-lg border text-sm ${isDarkMode ? 'border-slate-700 hover:bg-slate-800' : 'border-slate-300 hover:bg-slate-100'}`}
          >
            Close
          </button>
        </div>

        {/* Range selector */}
        <section className={`rounded-xl border p-4 mb-4 ${subBg}`}>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h3 className="text-sm font-semibold">1. Choose excerpt</h3>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {hasPages && (
                <span className={`px-2 py-0.5 rounded-full border ${
                  pageIndex.precision === 'exact'
                    ? 'border-emerald-600/50 text-emerald-500'
                    : 'border-amber-600/50 text-amber-500'
                }`}>
                  {pageIndex.precision === 'exact'
                    ? `Exact PDF pages (${pageIndex.pageCount})`
                    : `Approximate page numbers (${pageIndex.pageCount})`}
                </span>
              )}
              {!hasPages && (
                <span className="px-2 py-0.5 rounded-full border border-slate-500/50 text-slate-400">
                  No page breaks found — select by text range
                </span>
              )}
              {range.endPage !== undefined && range.endPage < pageIndex.pageCount && (
                <button
                  type="button"
                  disabled={controlsLocked}
                  onClick={() => selectBatch((range.endPage ?? 0) + 1)}
                  className="px-2 py-0.5 rounded border border-indigo-500/50 text-indigo-400 hover:bg-indigo-500/10 disabled:opacity-50"
                >
                  Next {AUDIOBOOK_DEFAULT_MAX_PAGES} pages
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap gap-2 mb-3 text-xs">
            {hasPages && (
              <button
                type="button"
                disabled={controlsLocked}
                onClick={() => {
                  setSelectionSource('pages');
                  applyPageRange(pageStartInput, pageEndInput);
                }}
                className={`px-2.5 py-1 rounded-md border disabled:opacity-50 ${selectionSource === 'pages' ? 'bg-indigo-600 text-white border-indigo-600' : 'border-slate-500/40'}`}
              >
                By pages
              </button>
            )}
            <button
              type="button"
              disabled={controlsLocked}
              onClick={() => {
                setSelectionSource('text-slice');
                applySliceRange(sliceStartInput, sliceEndInput);
              }}
              className={`px-2.5 py-1 rounded-md border disabled:opacity-50 ${selectionSource === 'text-slice' ? 'bg-indigo-600 text-white border-indigo-600' : 'border-slate-500/40'}`}
            >
              By text offset
            </button>
            {readerRange && (
              <button
                type="button"
                disabled={controlsLocked}
                onClick={() => applyRange(readerRange)}
                className={`px-2.5 py-1 rounded-md border disabled:opacity-50 ${selectionSource === readerRange.source ? 'bg-indigo-600 text-white border-indigo-600' : 'border-slate-500/40'}`}
              >
                {readerRange.source === 'from-here' ? 'Listen from here' : 'From reader selection'}
              </button>
            )}
          </div>

          {selectionSource === 'from-here' ? (
            <div className="text-sm mb-3 space-y-2">
              <p className="font-medium">
                {range.startPage !== undefined
                  ? `From page ${range.startPage} through page ${range.endPage}`
                  : `From here · ${(range.endOffset - range.startOffset).toLocaleString()} characters`}
              </p>
              {readerRange?.source === 'from-here' && anchor !== undefined &&
                anchor > readerRange.startOffset && range.endOffset === readerRange.endOffset &&
                (range.startOffset === anchor || range.startOffset === readerRange.startOffset) && (
                <label className="flex items-center gap-2">
                  <input type="checkbox" disabled={controlsLocked} checked={range.startOffset === anchor}
                    onChange={event => applyRange(event.target.checked ? { ...readerRange, startOffset: anchor } : readerRange)} />
                  Start at the selected word instead of the sentence
                </label>
              )}
            </div>
          ) : selectionSource === 'pages' && hasPages ? (
            <div className="flex flex-wrap items-center gap-3 text-sm mb-3">
              <label className="flex items-center gap-1.5">
                <span className={textSub}>From page</span>
                <input
                  type="number"
                  min={1}
                  max={pageIndex.pageCount}
                  value={pageStartInput}
                  disabled={controlsLocked}
                  onChange={e => applyPageRange(e.target.value, pageEndInput)}
                  aria-label="Start page"
                  className={`${inputCls} w-20 disabled:opacity-50`}
                />
              </label>
              <label className="flex items-center gap-1.5">
                <span className={textSub}>to</span>
                <input
                  type="number"
                  min={1}
                  max={pageIndex.pageCount}
                  value={pageEndInput}
                  disabled={controlsLocked}
                  onChange={e => applyPageRange(pageStartInput, e.target.value)}
                  aria-label="End page"
                  className={`${inputCls} w-20 disabled:opacity-50`}
                />
              </label>
              <span className={`text-xs ${textSub}`}>of {pageIndex.pageCount} (max {AUDIOBOOK_DEFAULT_MAX_PAGES} per batch)</span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3 text-sm mb-3">
              <label className="flex items-center gap-1.5">
                <span className={textSub}>Start char</span>
                <input
                  type="number"
                  min={0}
                  max={book.content.length}
                  value={sliceStartInput}
                  disabled={controlsLocked}
                  onChange={e => applySliceRange(e.target.value, sliceEndInput)}
                  aria-label="Start character offset"
                  className={`${inputCls} w-28 disabled:opacity-50`}
                />
              </label>
              <label className="flex items-center gap-1.5">
                <span className={textSub}>End char</span>
                <input
                  type="number"
                  min={0}
                  max={book.content.length}
                  value={sliceEndInput}
                  disabled={controlsLocked}
                  onChange={e => applySliceRange(sliceStartInput, e.target.value)}
                  aria-label="End character offset"
                  className={`${inputCls} w-28 disabled:opacity-50`}
                />
              </label>
              <span className={`text-xs ${textSub}`}>of {book.content.length.toLocaleString()}</span>
            </div>
          )}

          {afterContents && selectionSource === 'pages' && !rangeError && (range.startPage ?? 1) < afterContents && (
            <button type="button" className="control mb-3" disabled={controlsLocked}
              onClick={() => selectBatch(afterContents)}>
              Skip contents · Start on page {afterContents}
            </button>
          )}
          {rangeError && (
            <div role="alert" className="mb-2 rounded-lg border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-400">
              {rangeError}
            </div>
          )}
          {lastCompletedEnd && lastCompletedEnd.offset > 0 && (
            <p className={`text-xs mb-2 ${textSub}`}>
              Last fully completed range ended at {lastCompletedEnd.page ? `page ${lastCompletedEnd.page}` : `character ${lastCompletedEnd.offset.toLocaleString()}`}.
            </p>
          )}
          {emptyPagesCount > 0 && (
            <p className="text-xs text-amber-500 mb-2">
              {emptyPagesCount} blank page(s) in this range will be kept in numbering and skipped when splitting.
            </p>
          )}
          {pageIndex.precision === 'approximate' && (selectionSource === 'pages' || selectionSource === 'from-here') && (
            <p className="text-xs text-amber-500 mb-2">
              Legacy book: page boundaries were estimated from blank-line breaks and may drift if PDF text contains internal paragraphs.
            </p>
          )}

          {!rangeError && (preview.isEmpty ? (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-400">
              This selection contains no readable text. Choose a different page range or text slice before starting.
            </div>
          ) : (
            <div className="space-y-1.5 text-xs">
              <div>
                <span className={`font-semibold ${textSub}`}>Start: </span>
                <span className="font-serif italic break-words">&ldquo;{preview.startPreview}&rdquo;</span>
              </div>
              {preview.endPreview !== preview.startPreview && (
                <div>
                  <span className={`font-semibold ${textSub}`}>End: </span>
                  <span className="font-serif italic break-words">&ldquo;{preview.endPreview}&rdquo;</span>
                </div>
              )}
            </div>
          ))}
        </section>

        {/* Free tier & API key safety banner */}
        {generationBlocked && (
          <div className={`mb-4 rounded-xl border p-3.5 text-sm ${isDarkMode ? 'bg-amber-950/40 border-amber-700/70 text-amber-200' : 'bg-amber-50 border-amber-300 text-amber-900'}`}>
            <p className="font-semibold mb-1">
              {!envFlags.apiKeyPresent
                ? 'New audio generation is disabled (missing GEMINI_API_KEY)'
                : 'New audio generation is blocked until Free Tier is confirmed'}
            </p>
            <p className="text-xs leading-relaxed">
              {!envFlags.apiKeyPresent
                ? 'This build has no GEMINI_API_KEY configured. You can still select excerpts and play or download already saved parts.'
                : 'Verify that the project owning GEMINI_API_KEY is on Gemini Free Tier with no paid billing enabled, then rebuild with READLATE_FREE_TIER_CONFIRMED=true. You can still select excerpts and play or download saved parts.'}
              {' '}
              For local generation without Gemini, select Piper with Ollama or Original only.{' '}
              <a href={AI_STUDIO_KEYS_URL} target="_blank" rel="noreferrer" className="underline">AI Studio keys</a>
              {' · '}
              <a href={AI_STUDIO_RATE_LIMITS_URL} target="_blank" rel="noreferrer" className="underline">Rate limits</a>
            </p>
          </div>
        )}

        {storageError && (
          <div role="alert" className="mb-4 rounded-xl border border-red-500/50 bg-red-500/10 p-3 text-xs text-red-400">
            {storageError}
          </div>
        )}

        {!hasLoadedProgress && (
          <div role="status" className="mb-4 rounded-xl border border-indigo-500/40 bg-indigo-500/10 p-3 text-xs text-indigo-300">
            Loading saved audiobook progress…
          </div>
        )}

        {/* Saved jobs switcher */}
        {savedJobs.length > 0 && (
          <div className={`mb-4 rounded-xl border p-3 text-xs ${subBg}`}>
            <p className={`font-semibold mb-2 ${textSub}`}>Saved preparations for this book</p>
            <div className="flex flex-wrap gap-1.5">
              {savedJobs.slice(0, 5).map(j => {
                const label = j.range.startPage !== undefined && j.range.endPage !== undefined
                  ? `p. ${j.range.startPage}–${j.range.endPage}`
                  : `chars ${j.range.startOffset}–${j.range.endOffset}`;
                const active = jobState?.id === j.id;
                return (
                  <button
                    key={j.id}
                    type="button"
                    disabled={controlsLocked}
                    onClick={() => applySavedJobSelection(j)}
                    className={`px-2 py-1 rounded border transition-colors disabled:opacity-50 ${
                      active ? 'bg-indigo-600 text-white border-indigo-600' : 'border-slate-500/40 hover:bg-indigo-500/10'
                    }`}
                  >
                    {label} · {j.mode} · {j.targetLanguage.toUpperCase()} ·{' '}
                    {j.localTranslation && `${j.localTranslation.model} (${j.localTranslation.style}) · `}
                    {j.piper ? 'Piper ' + activeVoices(j).join(' / ') : j.voice} · {j.completedParts}/{j.totalParts}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Mode & Settings */}
        <section className={`rounded-xl border p-4 mb-4 ${subBg}`}>
          <h3 className="text-sm font-semibold mb-3">2. Mode, language &amp; voice</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
            <label className="flex flex-col gap-1 min-w-0">
              <span className={`text-xs ${textSub}`}>Speech engine</span>
              <select aria-label="Speech engine" className={inputCls} disabled={controlsLocked}
                value={localSpeech ? 'piper' : 'gemini'}
                onChange={event => setLocalSpeech(event.target.value === 'piper')}>
                <option value="gemini">Gemini</option>
                <option value="piper">Piper · local speech</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 min-w-0">
              <span className={`text-xs ${textSub}`}>Playback mode</span>
              <select
                aria-label="Audiobook mode"
                value={mode}
                onChange={e => setMode(e.target.value as AudiobookMode)}
                disabled={controlsLocked}
                className={inputCls}
              >
                <option value="bilingual">Original → Translation (default)</option>
                <option value="translation">Translation only</option>
                <option value="original">Original only (0 translation calls)</option>
              </select>
            </label>

            <label className="flex flex-col gap-1 min-w-0">
              <span className={`text-xs ${textSub}`}>Translation language</span>
              <select
                aria-label="Audiobook translation language"
                value={language}
                onChange={e => { if (isLanguageCode(e.target.value)) handleLanguageChange(e.target.value); }}
                disabled={controlsLocked || mode === 'original'}
                className={inputCls}
              >
                {LANGUAGES.map(l => (
                  <option key={l.code} value={l.code}>{l.native} ({l.name})</option>
                ))}
              </select>
            </label>

            {localSpeech ? (
              <>
                {mode !== 'original' && (
                  <label className="flex flex-col gap-1 min-w-0">
                    <span className={`text-xs ${textSub}`}>Translation engine</span>
                    <select className={inputCls} aria-label="Translation engine" disabled={controlsLocked}
                      value={translator?.model ?? 'gemini'}
                      onChange={event => {
                        const model = event.target.value;
                        setTranslator(model === 'qwen3:8b' || model === 'qwen3:14b' || model === 'gpt-oss:20b'
                          ? { model, style: translator?.style ?? 'natural' } : undefined);
                      }}>
                      <option value="gemini">Gemini · cloud</option>
                      <option value="qwen3:8b">Ollama · Qwen3 8B</option>
                      <option value="qwen3:14b">Ollama · Qwen3 14B</option>
                      <option value="gpt-oss:20b">Ollama · GPT-OSS 20B</option>
                    </select>
                  </label>
                )}
                {localTranslation && (
                  <label className="flex flex-col gap-1 min-w-0">
                    <span className={`text-xs ${textSub}`}>Translation style</span>
                    <select className={inputCls} aria-label="Translation style" disabled={controlsLocked}
                      value={localTranslation.style}
                      onChange={event => setTranslator({
                        ...localTranslation, style: event.target.value as LocalTranslation['style'],
                      })}>
                      <option value="natural">Natural</option>
                      <option value="literal">Literal</option>
                      <option value="literary">Literary</option>
                    </select>
                  </label>
                )}
                {(['original', 'translation'] as const).map(kind => {
                  if (mode !== 'bilingual' && mode !== kind) return null;
                  const value = kind === 'original' ? localVoices.original : translatedVoice;
                  const options = kind === 'original' ? available : translationVoices;
                  return (
                    <label className="flex flex-col gap-1 min-w-0" key={kind}>
                      <span className={`text-xs ${textSub}`}>{kind === 'original' ? 'Original voice' : 'Translation voice'}</span>
                      <select value={value} disabled={controlsLocked} className={inputCls}
                        onChange={event => setLocalVoices({ ...localVoices, [kind]: event.target.value })}>
                        {!options.includes(value) && <option value={value}>{value || 'No matching voice'}</option>}
                        {options.map(v => <option key={v} value={v}>{v}</option>)}
                      </select>
                    </label>
                  );
                })}
                <div className="sm:col-span-2 text-xs space-y-2">
                  <p>Run <code>npm run piper</code> in Readlate on this computer. Allow local network access if prompted.</p>
                  {localTranslation && (
                    <p>Start Ollama locally. If the model is missing, run <code>ollama pull {localTranslation.model}</code>.
                      {' '}Translations are saved every {LOCAL_BATCH_SIZE} sentences or at the end of the part.</p>
                  )}
                  <button type="button" className="control" disabled={controlsLocked} onClick={checkVoices}>
                    {checking ? 'Checking…' : 'Check installed voices'}
                  </button>
                  {checkError ? <p role="alert">Cannot reach Piper at 127.0.0.1:8765.</p>
                    : installed && <p role="status">{installed.length} local voices available.</p>}
                  {missingVoice && <p role="alert">Install a matching Piper voice and check again.</p>}
                  {mode === 'bilingual' && <p>Original and translation alternate with one second of silence.</p>}
                </div>
              </>
            ) : (
              <label className="flex flex-col gap-1 min-w-0">
                <span className={`text-xs ${textSub}`}>Voice (changing keeps cached translation)</span>
                <select
                  aria-label="Voice"
                  value={voice}
                  onChange={e => setVoice(e.target.value as AudiobookVoice)}
                  disabled={controlsLocked}
                  className={inputCls}
                >
                  {AUDIOBOOK_VOICES.map(v => (
                    <option key={v} value={v}>{v}</option>
                  ))}
                </select>
              </label>
            )}

            {!localSpeech && mode === 'bilingual' && (
              <label className="flex flex-col gap-1 min-w-0">
                <span className={`text-xs ${textSub}`}>Bilingual pacing</span>
                <select
                  aria-label="Bilingual pacing strategy"
                  value={ttsStrategy}
                  onChange={e => setTtsStrategy(e.target.value as BilingualTtsStrategy)}
                  disabled={controlsLocked}
                  className={inputCls}
                >
                  <option value="batched">Batched (1 TTS call/part, model pause tag)</option>
                  <option value="per-segment">Exact 1s PCM pauses (2 TTS calls/sentence)</option>
                </select>
              </label>
            )}
          </div>

          {!localSpeech && <p className={`text-xs mt-2.5 ${textSub}`}>
            Models: {AUDIOBOOK_TRANSLATION_MODEL} &amp; {AUDIOBOOK_TTS_MODEL}. Target language: <strong className="text-inherit">{selectedLanguageLabel}</strong>
            {language !== targetLanguage && (
              <span className="ml-1 text-amber-500">
                (restored from saved job; library default is {LANGUAGES.find(l => l.code === targetLanguage)?.native ?? targetLanguage})
              </span>
            )}
            .{' '}
            {mode === 'bilingual'
              ? ttsStrategy === 'batched'
                ? 'Order: original sentence → <short pause> tag → translated sentence. Batched mode saves Free Tier quota, though exact pause length depends on Gemini TTS output and should be checked on one test part.'
                : 'Order: original sentence → exact 1s PCM silence → translated sentence → exact 1s PCM silence. Uses significantly more TTS quota.'
              : mode === 'translation'
                ? 'One translation request and one TTS request per part.'
                : 'Reads the original text directly with zero translation requests.'}
          </p>}
          <div className={`text-xs mt-3 leading-relaxed ${textSub}`}>
            {localSpeech
              ? cloudRequired
                ? 'Hybrid mode sends text to Gemini for translation only. Piper generates speech on this computer.'
                : localTranslation
                  ? 'Ollama translates and Piper reads on this computer. No text is sent to Gemini.'
                  : 'Piper generates the audiobook on this computer. No text is sent to Gemini.'
              : 'Selected text is sent to Gemini when you click Prepare.'}
            {cloudRequired && ' On the Free Tier, Google may use submitted data to improve products.'}
            {' '}Keep this tab open while preparing. Downloaded MP3 files play offline.
          </div>
        </section>

        {/* Estimate & Queue Actions */}
        <section className={`rounded-xl border p-4 mb-4 ${subBg}`}>
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
            <h3 className="text-sm font-semibold">3. Prepare parts</h3>
            <span className={`text-xs ${textSub}`}>
              {estimate.partCount} part(s) · ~{estimate.totalWords} words · ~{estimate.estimatedMinutes} min
            </span>
          </div>

          <div className={`text-xs mb-3 flex flex-wrap gap-x-4 gap-y-1 ${textSub}`}>
            <span>Estimated calls (from scratch): <strong className="text-inherit">{translationCalls}</strong> {localTranslation ? 'local Ollama' : 'translation'} + <strong className="text-inherit">{estimate.ttsCalls}</strong> {localSpeech ? 'local Piper' : 'Gemini TTS'}</span>
            <span>Ready now: <strong className="text-inherit">{readyPartNumbers.length} / {parts.length}</strong></span>
            {partialSegmentsCount > 0 && (
              <span>Saved partial segments: <strong className="text-inherit">{partialSegmentsCount}</strong></span>
            )}
            {jobState && (
              <span>Successful responses recorded: <strong className="text-inherit">{jobState.translationCallsMade}</strong> tr / <strong className="text-inherit">{jobState.ttsCallsMade}</strong> TTS</span>
            )}
          </div>

          <p className={`text-[11px] mb-3 ${textSub}`}>
            Parts contain about 250–400 words each. {cloudRequired && 'Gemini daily limits may stop preparation before completion.'}
          </p>

          {/* Status / Error banner */}
          {jobState?.status === 'running' && (
            <div role="status" className="mb-3 rounded-lg border border-indigo-500/40 bg-indigo-500/10 p-2.5 text-xs text-indigo-300">
              Preparing part {jobState.currentPartNumber ?? '…'} of {parts.length} ({jobState.currentPhase ?? 'working'}
              {jobState.currentPhase === 'translating' && jobState.translationProgress &&
                ` · ${jobState.translationProgress.done}/${jobState.translationProgress.total} sentences`})…
            </div>
          )}
          {jobState?.lastError && (
            <div role="alert" className="mb-3 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-xs text-amber-400">
              <p className="font-semibold mb-0.5">{jobState.lastError.message}</p>
              <p>
                Ready parts preserved: {readyPartNumbers.length} of {parts.length}.
                {jobState.lastError.retryAt !== undefined && (
                  <> Earliest suggested retry: {formatRetryTime(jobState.lastError.retryAt)}.</>
                )}
              </p>
            </div>
          )}
          {cacheNotice && (
            <div role="status" className="mb-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-xs text-emerald-400">
              {cacheNotice}
            </div>
          )}

          {/* Action buttons */}
          <div className="flex flex-wrap gap-2">
            {!isRunning ? (
              <>
                {!hasResumableWork && !allReady && (
                  <button
                    type="button"
                    disabled={!canStartNewCalls}
                    onClick={() => { void runQueue(1); }}
                    className="bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-600 disabled:opacity-60 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
                  >
                    Prepare first part
                  </button>
                )}
                {hasResumableWork && !allReady && (
                  <>
                    <button
                      type="button"
                      disabled={!canStartNewCalls}
                      onClick={() => { void runQueue(undefined); }}
                      className="bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-600 disabled:opacity-60 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
                    >
                      Resume
                    </button>
                    <button
                      type="button"
                      disabled={!canStartNewCalls}
                      onClick={() => { void runQueue(1); }}
                      className="bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-600 disabled:opacity-60 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
                    >
                      Prepare next
                    </button>
                    <button
                      type="button"
                      disabled={!canStartNewCalls}
                      onClick={() => { void runQueue(undefined); }}
                      className={`border text-sm font-medium px-4 py-2 rounded-lg transition-colors ${isDarkMode ? 'border-slate-600 hover:bg-slate-800 disabled:opacity-50' : 'border-slate-300 hover:bg-slate-100 disabled:opacity-50'}`}
                    >
                      Prepare remaining
                    </button>
                  </>
                )}
                {allReady && (
                  <span className="text-xs text-emerald-500 font-medium py-2">
                    All {parts.length} part(s) are ready and cached locally.
                  </span>
                )}
              </>
            ) : (
              <button
                type="button"
                onClick={handlePause}
                className="bg-amber-600 hover:bg-amber-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
              >
                Pause
              </button>
            )}
          </div>
        </section>

        {/* Playback & Export */}
        <section className={`rounded-xl border p-4 ${subBg}`}>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h3 className="text-sm font-semibold">4. Listen &amp; download MP3</h3>
            <button
              type="button"
              onClick={() => { void handleDeleteAudio(); }}
              disabled={controlsLocked || (!hasReadyParts && !hasAnyCachedData && !lastCompletedEnd && partialSegmentsCount === 0)}
              className="text-xs text-red-400 hover:text-red-300 disabled:opacity-40"
            >
              Delete audio
            </button>
          </div>

          {hasReadyParts ? (
            <>
              <div className="flex flex-wrap gap-1.5 mb-3">
                {readyPartNumbers.map(partNo => (
                  <button
                    key={partNo}
                    type="button"
                    onClick={() => {
                      cancelPendingAutoAdvance();
                      pendingSeekRef.current = null;
                      setSelectedPartNumber(partNo);
                    }}
                    className={`px-2.5 py-1 rounded text-xs border transition-colors ${
                      selectedPartNumber === partNo
                        ? 'bg-indigo-600 text-white border-indigo-600'
                        : isDarkMode ? 'border-slate-700 hover:bg-slate-800' : 'border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    Part {partNo}
                  </button>
                ))}
              </div>

              {activePartRecord && (
                <div className="mb-3">
                  <div className={`text-xs mb-1.5 flex flex-wrap justify-between gap-2 ${textSub}`}>
                    <span>
                      Playing Part {selectedPartNumber} of {parts.length}
                      {activePartPlan?.startPage !== undefined && activePartPlan?.endPage !== undefined
                        ? ` (p. ${activePartPlan.startPage}–${activePartPlan.endPage})`
                        : ''}
                    </span>
                    <span>Duration: {formatDuration(activePartRecord.durationSec)}</span>
                  </div>
                  <audio
                    ref={audioElRef}
                    controls
                    preload="metadata"
                    src={activeAudioUrl ?? undefined}
                    onLoadedMetadata={handleLoadedMetadata}
                    onTimeUpdate={handlePlaybackTimeUpdate}
                    onEnded={handleAudioEnded}
                    className="w-full"
                  />
                </div>
              )}

              {isIncomplete && (
                <p className="text-xs text-amber-500 mb-2">
                  Incomplete recording: {contiguousReady.length} of {parts.length} contiguous parts ready from the start of the range.
                </p>
              )}

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!activePartRecord}
                  onClick={() => handleDownloadPart(selectedPartNumber)}
                  className={`border text-sm font-medium px-3.5 py-2 rounded-lg transition-colors ${isDarkMode ? 'border-slate-600 hover:bg-slate-800 disabled:opacity-50' : 'border-slate-300 hover:bg-slate-100 disabled:opacity-50'}`}
                >
                  Download part
                </button>
                <button
                  type="button"
                  disabled={contiguousReady.length === 0 || isExporting}
                  onClick={() => { void handleDownloadMerged(); }}
                  className="bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-600 disabled:opacity-60 text-white text-sm font-medium px-3.5 py-2 rounded-lg transition-colors"
                >
                  {isExporting ? 'Encoding MP3…' : `Download ready MP3 (${contiguousReady.length}/${parts.length})`}
                </button>
              </div>
              {exportProgress && <p className={`text-xs mt-2 ${textSub}`}>{exportProgress}</p>}
              {exportError && <p className="text-xs mt-2 text-red-400">{exportError}</p>}
            </>
          ) : (
            <p className={`text-xs ${textSub}`}>
              {partialSegmentsCount > 0
                ? `${partialSegmentsCount} partial audio segment(s) are cached. Click Resume to finish this part without re-downloading saved segments.`
                : 'No prepared parts for this range and settings yet. Click Prepare first part above to create a playable MP3 sample.'}
            </p>
          )}
        </section>
      </div>
    </div>
  );
};

export default AudiobookPanel;
