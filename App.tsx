import React, { useRef, useState } from 'react';
import Library from './components/Library';
import Reader from './components/Reader';
import AudiobookPanel from './components/AudiobookPanel';
import { Book } from './types';
import { getBooks } from './services/storage';
import { useTheme } from './hooks/useTheme';
import { getTargetLanguage, setTargetLanguage, LanguageCode } from './services/languages';
import type { InitialSelectionHint } from './services/audiobook/textRanges';
// Ensure IndexedDB cleanup listener is registered for book deletions.
import './services/audiobook/db';

const App: React.FC = () => {
  const [currentBook, setCurrentBook] = useState<Book | null>(null);
  const [audiobookTarget, setAudiobookTarget] = useState<{ book: Book; selection?: InitialSelectionHint } | null>(null);
  const lastListenTriggerRef = useRef<HTMLElement | null>(null);
  const [books, setBooks] = useState<Book[]>(getBooks);
  const { isDarkMode, toggleTheme, isPaper, togglePaper } = useTheme();
  const [targetLanguage, setTargetLanguageState] = useState<LanguageCode>(getTargetLanguage);

  const openAudiobook = (book: Book, selection?: InitialSelectionHint) => {
    lastListenTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAudiobookTarget({ book, selection });
  };

  const closeAudiobook = () => {
    setAudiobookTarget(null);
    const trigger = lastListenTriggerRef.current;
    lastListenTriggerRef.current = null;
    if (trigger) {
      requestAnimationFrame(() => trigger.focus());
    }
  };

  const changeTargetLanguage = (code: LanguageCode) => {
    setTargetLanguage(code);
    setTargetLanguageState(code);
  };

  const refreshLibrary = () => {
    setBooks(getBooks());
  };

  const handleSelectBook = (book: Book) => {
    setCurrentBook(book);
  };

  const handleBack = () => {
    // The reader flushes its reading position before calling this, so the
    // library can be re-read synchronously to show updated progress
    refreshLibrary();
    setCurrentBook(null);
  };

  return (
    <div className={`antialiased ${isDarkMode ? 'bg-slate-950 text-slate-100' : 'bg-slate-50 text-slate-900'} min-h-screen`}>
      {currentBook ? (
        <Reader 
          book={currentBook} 
          onBack={handleBack} 
          isDarkModeGlobal={isDarkMode}
          toggleGlobalTheme={toggleTheme}
          isPaper={isPaper}
          togglePaper={togglePaper}
          targetLanguage={targetLanguage}
          isModalOpen={Boolean(audiobookTarget)}
          onOpenAudiobook={(selection) => openAudiobook(currentBook, selection)}
        />
      ) : (
        <Library 
          books={books} 
          onSelectBook={handleSelectBook} 
          onListenBook={(book) => openAudiobook(book)}
          onRefresh={refreshLibrary} 
          isDarkMode={isDarkMode}
          toggleTheme={toggleTheme}
          isPaper={isPaper}
          togglePaper={togglePaper}
          targetLanguage={targetLanguage}
          onChangeTargetLanguage={changeTargetLanguage}
        />
      )}
      {audiobookTarget && (
        <AudiobookPanel
          book={audiobookTarget.book}
          targetLanguage={targetLanguage}
          onChangeTargetLanguage={changeTargetLanguage}
          isDarkMode={isDarkMode}
          initialSelection={audiobookTarget.selection}
          onClose={closeAudiobook}
        />
      )}
    </div>
  );
};

export default App;
