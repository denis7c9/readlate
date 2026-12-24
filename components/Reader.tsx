import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Book, SelectionState, TranslationResult, formatProgress } from '../types';
import { updateBookProgress } from '../services/storage';
import Tooltip from './Tooltip';
import { Headphones, ThemeControls } from './Controls';
import { translateText, generateSpeech, browserSpeak } from '../services/geminiService';
import { pcmToAudioBuffer } from '../services/audio';
import { selectWordAt, snapSelectionToWords } from '../utils/selectWordAt';
import { LanguageCode, languageName } from '../services/languages';
import type { InitialSelectionHint } from '../services/audiobook/textRanges';

interface ReaderProps {
  book: Book;
  onBack: () => void;
  isDarkModeGlobal: boolean;
  isPaper?: boolean;
  togglePaper?: () => void;
  toggleGlobalTheme: () => void;
  targetLanguage: LanguageCode;
  onOpenAudiobook?: (selection?: InitialSelectionHint) => void;
  isModalOpen?: boolean;
}

const Reader: React.FC<ReaderProps> = ({
  book, onBack, isDarkModeGlobal, toggleGlobalTheme, isPaper, togglePaper, targetLanguage, onOpenAudiobook, isModalOpen = false,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  
  // Settings
  const [fontSize, setFontSize] = useState(18);
  const [totalPages, setTotalPages] = useState(1);
  const [currentPage, setCurrentPage] = useState(1);
  // Live progress; `book.progress` is only the value at open time
  const [progress, setProgress] = useState(book.progress);
  const progressRef = useRef(book.progress);
  const [progressSaveFailed, setProgressSaveFailed] = useState(false);
  const [leaveAnyway, setLeaveAnyway] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef(false);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  
  // Interaction State
  const [selection, setSelection] = useState<SelectionState>({
    text: '', top: 0, left: 0, show: false
  });
  const capturedSelectionRef = useRef<InitialSelectionHint | undefined>(undefined);
  const [translation, setTranslation] = useState<TranslationResult | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [showControls, setShowControls] = useState(true);
  // Laying a whole book out in CSS columns can block for seconds, so paint the
  // chrome and a spinner first, mount the text after that frame, and hide the
  // spinner once the page count is known
  const [contentMounted, setContentMounted] = useState(false);
  const [isLayoutReady, setIsLayoutReady] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => setContentMounted(true), 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Create audio only on a user gesture, and release it when leaving the reader.
  useEffect(() => () => {
    const context = audioContextRef.current;
    audioContextRef.current = null;
    if (context) void context.close().catch(console.error);
  }, []);

  // The text flows through CSS columns. Each horizontal step is one viewport,
  // with a final spacer so even the last column has its full right margin.
  useEffect(() => {
    if (!contentMounted) return;
    let frame: number;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const container = containerRef.current;
        const text = textRef.current;
        if (!container?.clientWidth || !text) return;
        const width = container.clientWidth;
        const steps = Math.round((text.scrollWidth - text.clientWidth) / width);
        const target = Math.round(progressRef.current / 100 * steps);
        setTotalPages(steps + 1);
        setCurrentPage(target + 1);
        container.style.setProperty('--remaining-width', `${steps * width}px`);
        container.scrollLeft = target * width;
        setIsLayoutReady(true);
      });
    };
    measure();
    window.addEventListener('resize', measure);
    document.fonts?.addEventListener('loadingdone', measure);
    return () => {
      cancelAnimationFrame(frame);
      document.fonts?.removeEventListener('loadingdone', measure);
      window.removeEventListener('resize', measure);
    };
  }, [fontSize, book.content, contentMounted]);

  const persistProgress = useCallback((value: number) => {
    setProgress(value);
    const saved = updateBookProgress(book.id, value);
    setProgressSaveFailed(!saved);
    // A later failure must warn again before letting the reader leave
    if (saved) setLeaveAnyway(false);
  }, [book.id]);

  // Handle Scroll (Page Turn Detection). Smooth scrolling fires many events
  // mid-flight, so the page counter updates immediately but the position is
  // saved only once scrolling has settled (or on exit, see below).
  const handleScroll = useCallback(() => {
    if (!containerRef.current) return;
    const { scrollLeft, scrollWidth, clientWidth } = containerRef.current;
    const page = Math.round(scrollLeft / clientWidth) + 1;
    if (page !== currentPage) setCurrentPage(page);

    const maxScroll = scrollWidth - clientWidth;
    progressRef.current = maxScroll > 0 ? Math.min(100, (scrollLeft / maxScroll) * 100) : 0;
    setLeaveAnyway(false);

    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      persistProgress(progressRef.current);
    }, 150);
  }, [currentPage, persistProgress]);

  // Flush a pending save when leaving the reader; true if nothing was lost
  const flushProgress = useCallback((): boolean => {
    if (!persistTimerRef.current) return !progressSaveFailed;
    clearTimeout(persistTimerRef.current);
    persistTimerRef.current = null;
    return updateBookProgress(book.id, progressRef.current);
  }, [book.id, progressSaveFailed]);
  useEffect(() => () => { flushProgress(); }, [flushProgress]);

  // If the position can't be saved, say so and let a second click leave anyway
  const handleBack = () => {
    if (flushProgress() || leaveAnyway) {
      onBack();
      return;
    }
    setProgressSaveFailed(true);
    setLeaveAnyway(true);
  };

  // Always land on a page boundary, even if the container was mid-scroll
  const turnPage = useCallback((direction: 'next' | 'prev') => {
    if (!containerRef.current) return;
    const { scrollLeft, clientWidth } = containerRef.current;
    const page = Math.round(scrollLeft / clientWidth) + (direction === 'next' ? 1 : -1);
    containerRef.current.scrollTo({
      left: Math.max(0, page) * clientWidth,
      behavior: 'smooth'
    });
  }, []);

  // Wheel / trackpad: one gesture turns exactly one page. Movement is
  // accumulated until it crosses a threshold (trackpads start with tiny
  // deltas), then the handler locks; trackpads keep emitting inertia events
  // after the fingers lift, so it unlocks only once the stream goes quiet.
  const wheelRef = useRef<{ accumulated: number; turned: boolean; quiet: ReturnType<typeof setTimeout> | null }>({
    accumulated: 0, turned: false, quiet: null,
  });
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const WHEEL_THRESHOLD_PX = 20;
    const state = wheelRef.current;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // pinch-zoom
      e.preventDefault();
      const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      // deltaMode: 0 = pixels, 1 = lines, 2 = pages
      const delta = e.deltaMode === 1 ? raw * 20 : e.deltaMode === 2 ? raw * container.clientWidth : raw;

      if (state.quiet) clearTimeout(state.quiet);
      state.quiet = setTimeout(() => { state.accumulated = 0; state.turned = false; state.quiet = null; }, 200);
      if (state.turned) return;

      state.accumulated += delta;
      if (Math.abs(state.accumulated) < WHEEL_THRESHOLD_PX) return;
      state.turned = true;
      turnPage(state.accumulated > 0 ? 'next' : 'prev');
    };
    container.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', onWheel);
      if (state.quiet) clearTimeout(state.quiet);
    };
  }, [turnPage]);

  // Keyboard paging (disabled whenever a modal dialog like AudiobookPanel is open)
  useEffect(() => {
    if (isModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'BUTTON', 'SELECT', 'AUDIO'].includes(e.target.tagName)) return;
      switch (e.key) {
        case 'ArrowRight': case 'PageDown': case ' ':
          e.preventDefault(); turnPage('next'); break;
        case 'ArrowLeft': case 'PageUp':
          e.preventDefault(); turnPage('prev'); break;
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [turnPage, isModalOpen]);

  const captureSelection = useCallback(() => {
    const root = textRef.current;
    const selected = window.getSelection();
    if (!root || !selected || selected.isCollapsed || !selected.rangeCount) return;
    const range = selected.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return;
    const raw = selected.toString();
    const text = raw.trim();
    if (!text) return;
    // The book is a single text node. Avoid serializing the whole prefix
    // of a long book on each click, while supporting element ranges too.
    let startOffset = range.startOffset;
    if (range.startContainer !== root.firstChild) {
      const prefix = document.createRange();
      prefix.selectNodeContents(root);
      prefix.setEnd(range.startContainer, range.startOffset);
      startOffset = prefix.toString().length;
    }
    startOffset += raw.length - raw.trimStart().length;
    return { text, startOffset, endOffset: startOffset + text.length };
  }, []);

  const handleSelection = useCallback(() => {
    if (textRef.current) snapSelectionToWords(textRef.current);
    const hint = captureSelection();
    const selected = window.getSelection();
    if (!hint || !selected) return;
    capturedSelectionRef.current = hint;
    const rect = selected.getRangeAt(0).getBoundingClientRect();
    setSelection({ text: hint.text, top: rect.top, left: rect.left + rect.width / 2, show: true });
    setTranslation(null);
  }, [captureSelection]);

  const clearSelection = () => {
    const winSelection = window.getSelection();
    if (winSelection) winSelection.removeAllRanges();
    setSelection(prev => ({ ...prev, show: false }));
  };

  const handleTranslate = async (text: string) => {
    setTranslation({ original: text, translated: '', isLoading: true });
    try {
      const result = await translateText(text, languageName(targetLanguage));
      setTranslation({ original: text, translated: result, isLoading: false });
    } catch {
      setTranslation({ original: text, translated: '', isLoading: false, error: 'Offline or Error' });
    }
  };

  const handleSpeak = async (text: string) => {
    setIsPlaying(true);
    try {
      if (navigator.onLine) {
        const AudioContextClass = window.AudioContext
          || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioContextClass) throw new Error('Web Audio is unavailable');
        const audioContext = audioContextRef.current
          ?? new AudioContextClass({ sampleRate: 24000 });
        audioContextRef.current = audioContext;
        await audioContext.resume();
        const audioBuffer = pcmToAudioBuffer(audioContext, await generateSpeech(text));
        const source = audioContext.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(audioContext.destination);
        source.start(0);
        source.onended = () => setIsPlaying(false);
      } else {
        browserSpeak(text);
        setIsPlaying(false);
      }
    } catch (e) {
      console.error("Speech failed", e);
      browserSpeak(text);
      setIsPlaying(false);
    }
  };

  // While the mouse is down inside the text, keep the growing selection snapped to words
  useEffect(() => {
    const onSelectionChange = () => {
      if (isDraggingRef.current && textRef.current) snapSelectionToWords(textRef.current);
    };
    const onMouseUp = () => { isDraggingRef.current = false; };
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('mouseup', onMouseUp);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('mouseup', onMouseUp);
    };
  }, []);

  // Single click on a word selects it and opens the tooltip; a drag selection
  // is already handled on mouseup, and clicks on whitespace fall through to
  // the controls toggle below
  const handleTextClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (window.getSelection()?.toString()) return;
    if (selectWordAt(e.clientX, e.clientY, e.currentTarget)) {
      e.stopPropagation();
      handleSelection();
    }
  };

  // Toggle controls on click (unless selecting text)
  const handleContentClick = () => {
    if (window.getSelection()?.toString()) return;
    setShowControls(!showControls);
  };

  return (
    <div className="reader flex flex-col w-screen overflow-hidden">
      {/* Controls / Header */}
      <div 
        className={`absolute top-0 left-0 right-0 z-20 transition-transform duration-300 ${showControls ? 'translate-y-0' : '-translate-y-full'}`}
      >
        <header className="reader-toolbar">
          <button onClick={handleBack} className="back-link" aria-label="Library">
            <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 19l-7-7 7-7" />
            </svg>
            <span>Library</span>
          </button>
          <div className="reader-title">{book.title}</div>
          <div className="reader-actions">
             {onOpenAudiobook && (
               <button
                 type="button"
                 onMouseDown={() => {
                   // Tooltip clears the browser selection before click.
                   capturedSelectionRef.current = captureSelection();
                 }}
                 onClick={() => {
                   const hint = capturedSelectionRef.current;
                   capturedSelectionRef.current = undefined;
                   onOpenAudiobook(hint);
                 }}
                 aria-label="Listen to book"
                 className="control primary"
               >
                 <Headphones /> <span>Listen</span>
               </button>
             )}
             <div className="size-controls">
               <button onClick={() => setFontSize(s => Math.max(14, s - 2))} aria-label="Decrease font size">A−</button>
               <span>{fontSize}</span>
               <button onClick={() => setFontSize(s => Math.min(36, s + 2))} aria-label="Increase font size">A+</button>
             </div>
             <ThemeControls isDarkMode={isDarkModeGlobal} toggleTheme={toggleGlobalTheme} isPaper={isPaper} togglePaper={togglePaper} />
          </div>
        </header>
      </div>

      {/* Reader Area (Paged View) */}
      <div 
        className="flex-1 relative h-full w-full flex flex-col justify-center"
        onClick={handleContentClick}
      >
        <div 
          ref={containerRef}
          onScroll={handleScroll}
          onMouseUp={handleSelection}
          className="reader-pages h-full w-full overflow-x-auto overflow-y-hidden no-scrollbar flex items-center"
        >
          <div
             ref={textRef}
             className="reader-text font-serif whitespace-pre-wrap"
             onClick={handleTextClick}
             onMouseDown={() => { isDraggingRef.current = true; }}
             style={{
               columnFill: 'auto',
               // Calc height to account for header/footer (approx 160px total buffer)
               // This ensures text doesn't flow under the UI elements
               height: 'calc(100% - 160px)', 
               width: '100%',
               flexShrink: 0,
               fontSize: `${fontSize}px`,
               lineHeight: '1.7',
               overflowWrap: 'anywhere'
             }}
          >
             {contentMounted ? book.content : null}
          </div>
        </div>

        {!isLayoutReady && (
          <div
            role="status"
            className="reader-loading absolute inset-0 z-10 flex flex-col items-center justify-center gap-3"
          >
            <svg className="animate-spin h-6 w-6" viewBox="0 0 24 24" aria-hidden="true">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none"></circle>
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
            </svg>
            <span className="text-sm">Opening book…</span>
          </div>
        )}

        {/* Click zones for page turning (Desktop/Mouse) */}
        <div className="absolute inset-y-0 left-0 w-12 md:w-16 cursor-pointer hover:bg-black/5 z-0 hidden md:block" title="Previous Page" onClick={(e) => { e.stopPropagation(); turnPage('prev'); }}></div>
        <div className="absolute inset-y-0 right-0 w-12 md:w-16 cursor-pointer hover:bg-black/5 z-0 hidden md:block" title="Next Page" onClick={(e) => { e.stopPropagation(); turnPage('next'); }}></div>
      </div>

      {/* Footer / Progress */}
      <div 
        className={`reader-footer absolute bottom-0 left-0 right-0 p-3 text-center text-xs z-20 transition-transform duration-300 ${showControls ? 'translate-y-0' : 'translate-y-full'}`}
      >
        Page {currentPage} of {totalPages} • {formatProgress(progress)}
        {progressSaveFailed && (
          <span className="ml-2 text-red-500">
            • Progress not saved: browser storage is full{leaveAnyway && ' — click Library again to leave anyway'}
          </span>
        )}
      </div>

      <Tooltip 
        selection={selection}
        onTranslate={handleTranslate}
        onSpeak={handleSpeak}
        onListenFromHere={onOpenAudiobook && (() => {
          const hint = capturedSelectionRef.current;
          if (!hint) return;
          capturedSelectionRef.current = undefined;
          clearSelection();
          onOpenAudiobook({ ...hint, fromHere: true });
        })}
        onClose={clearSelection}
        translation={translation}
        isPlaying={isPlaying}
      />
    </div>
  );
};

export default Reader;