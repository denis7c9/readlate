import React, { useRef, useState } from 'react';
import { Book, formatProgress } from '../types';
import { deleteBook, saveBook } from '../services/storage';
import { extractPdfWithPageRanges } from '../services/pdf';
import { LANGUAGES, LanguageCode, isLanguageCode } from '../services/languages';
import { Headphones, ThemeControls } from './Controls';

interface LibraryProps {
  isPaper?: boolean;
  togglePaper?: () => void;
  books: Book[];
  onSelectBook: (book: Book) => void;
  onListenBook?: (book: Book) => void;
  onRefresh: () => void;
  isDarkMode: boolean;
  toggleTheme: () => void;
  targetLanguage: LanguageCode;
  onChangeTargetLanguage: (code: LanguageCode) => void;
}

const Library: React.FC<LibraryProps> = ({
  books, onSelectBook, onListenBook, onRefresh, isDarkMode, toggleTheme, isPaper, togglePaper, targetLanguage, onChangeTargetLanguage,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setIsProcessing(true);
    try {
      let content = '';
      let pageRanges: Book['pageRanges'];
      if (file.type === 'application/pdf' || file.name.endsWith('.pdf')) {
        const extracted = await extractPdfWithPageRanges(file);
        content = extracted.content;
        pageRanges = extracted.pageRanges;
      } else {
        // Fallback for text files if somehow selected
        content = await file.text();
      }

      if (content) {
        saveBook(file.name, content, pageRanges);
        onRefresh();
      } else {
        alert("Could not extract text from this file.");
      }
    } catch (e) {
      alert("Error processing file. Ensure it contains selectable text.");
      console.error(e);
    } finally {
      setIsProcessing(false);
      event.target.value = ''; // Reset input
    }
  };

  const handleDelete = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if(confirm("Delete this book?")) {
      deleteBook(id);
      onRefresh();
    }
  };

  return (
    <main className="library">
      <div className="shelf">
        <header className="masthead">
          <div className="wordmark">
            <svg width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
              <path d="M16 9Q10 5 2 6v18q8-1 14 3 6-4 14-3V6q-8-1-14 3v18" />
              <path d="M21 5v12l3-3 3 3V4z" fill="currentColor" />
            </svg>
            Readlate
          </div>
          <label className="language">
            Translate to
            <select
              aria-label="Translation language"
              value={targetLanguage}
              onChange={e => { if (isLanguageCode(e.target.value)) onChangeTargetLanguage(e.target.value); }}
            >
              {LANGUAGES.map(l => <option key={l.code} value={l.code}>{l.native}</option>)}
            </select>
          </label>
          <ThemeControls {...{ isDarkMode, toggleTheme, isPaper, togglePaper }} />
        </header>

        <div className="library-title">
          <h1>My Library</h1>
          <button onClick={() => fileInputRef.current?.click()} disabled={isProcessing} className="control primary">
            {isProcessing ? 'Processing…' : <><span aria-hidden="true">＋</span> Upload Book</>}
          </button>
          <input type="file" ref={fileInputRef} onChange={handleFileUpload} accept=".pdf, application/pdf" hidden />
        </div>

        {books.length === 0 ? (
          <section className="empty-shelf">
            <div className="book-stack" aria-hidden="true"><i /><i /><i /></div>
            <h2>No books yet</h2>
            <p>Upload a PDF to start reading and listening.</p>
            <p>Your library stays in this browser.</p>
          </section>
        ) : (
          <ul className="book-grid">
            {books.map(book => (
              <li key={book.id} className="book-card">
                <button className="read-book" onClick={() => onSelectBook(book)} aria-label={`Read ${book.title}`}>
                  <span className="cover" aria-hidden="true">
                    <svg viewBox="0 0 64 84" fill="none" stroke="currentColor" strokeWidth="1.25">
                      <circle cx="33" cy="33" r="13" />
                      <path d="M6 48Q26 26 59 51M6 53Q25 37 59 56M6 58Q27 46 59 61M6 63Q28 54 59 66" />
                    </svg>
                  </span>
                  <span className="book-details">
                    <span className="book-title">{book.title}</span>
                    <span className="book-meta">PDF · Added {new Date(book.createdAt).toLocaleDateString()}</span>
                  </span>
                </button>
                <div className="book-actions">
                  <div className="book-progress">
                    {formatProgress(book.progress)} complete
                    <progress value={book.progress} max={100} aria-label={`Reading progress for ${book.title}`} />
                  </div>
                  {onListenBook && (
                    <button className="control" onClick={() => onListenBook(book)} aria-label={`Listen to ${book.title}`}>
                      <Headphones /> Listen
                    </button>
                  )}
                  <button className="delete-book" aria-label={`Delete ${book.title}`} title="Delete book" onClick={e => handleDelete(e, book.id)}>
                    <svg width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
                    </svg>
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {isPaper && (
          <footer className="mt-8 text-center text-xs text-[var(--muted)]">
            Paper theme inspired by{' '}
            <a href="https://slowreader.app/" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
              Slow Reader
            </a>
          </footer>
        )}
      </div>
    </main>
  );
};

export default Library;
