export function Headphones() {
  return (
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <path d="M3 16v-4a9 9 0 0 1 18 0v4" />
      <rect x="3" y="12" width="5" height="9" rx="2" />
      <rect x="16" y="12" width="5" height="9" rx="2" />
    </svg>
  );
}

interface ThemeControlsProps {
  isPaper?: boolean;
  togglePaper?: () => void;
  isDarkMode: boolean;
  toggleTheme: () => void;
}

export function ThemeControls({ isPaper, togglePaper, isDarkMode, toggleTheme }: ThemeControlsProps) {
  return (
    <div className="theme-controls">
      {togglePaper && (
        <button className="control" onClick={togglePaper} aria-pressed={isPaper} aria-label="Paper" title="Paper">
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
            <path d="M6 4h15v14a3 3 0 0 1-3 3H5a2 2 0 0 1-2-2V8h3m0-4v15a2 2 0 0 1-2 2M9 8h9M9 12h9M9 16h6" />
          </svg>
          <span>Paper</span>
        </button>
      )}
      <button className="control mode-switch" onClick={toggleTheme} title={isDarkMode ? 'Light theme' : 'Dark theme'}>
        {isDarkMode ? '☀' : '☾'}
      </button>
    </div>
  );
}
