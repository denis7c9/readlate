import React, { useEffect, useRef } from 'react';
import { SelectionState, TranslationResult } from '../types';
import { Headphones } from './Controls';

interface TooltipProps {
  selection: SelectionState;
  onTranslate: (text: string) => void;
  onSpeak: (text: string) => void;
  onListenFromHere?: () => void;
  onClose: () => void;
  translation: TranslationResult | null;
  isPlaying: boolean;
}

const Tooltip: React.FC<TooltipProps> = ({
  selection, onTranslate, onSpeak, onListenFromHere, onClose, translation, isPlaying,
}) => {
  const tooltipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!selection.show) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (!tooltipRef.current?.contains(event.target as Node)) onClose();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [selection.show, onClose]);

  if (!selection.show) return null;

  // Keep the actions reachable for the first line and both margins.
  const above = selection.top >= 212;
  const halfWidth = Math.min(144, window.innerWidth / 2 - 8);
  const style: React.CSSProperties = {
    left: Math.max(halfWidth + 8, Math.min(window.innerWidth - halfWidth - 8, selection.left)),
    top: above ? selection.top - 10 : selection.top + 38,
    transform: above ? 'translate(-50%, -100%)' : 'translateX(-50%)',
    maxHeight: above ? selection.top - 18 : window.innerHeight - selection.top - 46,
  };

  return (
    <div ref={tooltipRef} style={style} className="selection-menu" role="group" aria-label="Selected text">
      <p className="selected-quote">“{selection.text}”</p>
      {translation ? (
        <div role="status">{translation.isLoading ? 'Translating…' : translation.error || translation.translated}</div>
      ) : (
        <div className="word-actions">
          <button onClick={() => onTranslate(selection.text)} className="control">Translate</button>
          <button onClick={() => onSpeak(selection.text)} disabled={isPlaying} className="control">
            {isPlaying ? 'Playing…' : 'Listen'}
          </button>
        </div>
      )}
      {onListenFromHere && (
        <button onClick={onListenFromHere} className="control primary">
          <Headphones /> Listen from here
        </button>
      )}
    </div>
  );
};

export default Tooltip;
