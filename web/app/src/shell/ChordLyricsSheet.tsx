import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChordSheetRow } from '@/playback/chords/chordLyricsAlign';
import { transposeChord } from '@/playback/chords/guitarVoicings';

const MANUAL_SCROLL_PAUSE_MS = 4000;
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);

function formatTime(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface ChordLyricsSheetProps {
  rows: ChordSheetRow[];
  activeSegmentIndex: number;
  activeRowIdx: number;
  effectiveShift: number;
  preferFlats: boolean;
  onSeek: (sec: number) => void;
  synced?: boolean;
  selectedChord?: string | null;
  onSelectChord?: (rawChord: string) => void;
}

export function ChordLyricsSheet({
  rows,
  activeSegmentIndex,
  activeRowIdx,
  effectiveShift,
  preferFlats,
  onSeek,
  synced = true,
  selectedChord = null,
  onSelectChord,
}: ChordLyricsSheetProps) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const manualTimerRef = useRef<number | null>(null);
  const snapNextRef = useRef(false);
  const [manualPaused, setManualPaused] = useState(false);

  const clearManualTimer = useCallback(() => {
    if (manualTimerRef.current !== null) {
      window.clearTimeout(manualTimerRef.current);
      manualTimerRef.current = null;
    }
  }, []);

  const pauseAutoScroll = useCallback(() => {
    if (!synced) return;
    setManualPaused(true);
    clearManualTimer();
    manualTimerRef.current = window.setTimeout(() => {
      manualTimerRef.current = null;
      setManualPaused(false);
    }, MANUAL_SCROLL_PAUSE_MS);
  }, [synced, clearManualTimer]);

  const scrollToRow = useCallback((rowIdx: number, forceSmooth = true) => {
    const container = scrollerRef.current;
    if (!container || rowIdx < 0) return;
    const el = container.querySelector<HTMLElement>(`[data-sheet-row="${rowIdx}"]`);
    if (!el) return;
    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const targetTop = Math.max(
      0,
      container.scrollTop + (elRect.top - containerRect.top) - (container.clientHeight - elRect.height) / 2,
    );
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: targetTop, behavior: reduced || !forceSmooth ? 'auto' : 'smooth' });
    }
  }, []);

  // Scroll the sheet container directly so programmatic movement never triggers manual-scroll lock.
  useEffect(() => {
    if (!synced || manualPaused || activeRowIdx < 0) return;
    const smooth = !snapNextRef.current;
    snapNextRef.current = false;
    scrollToRow(activeRowIdx, smooth);
  }, [activeRowIdx, synced, manualPaused, scrollToRow]);

  useEffect(() => clearManualTimer, [clearManualTimer]);

  const handleFollowSong = () => {
    clearManualTimer();
    snapNextRef.current = true;
    setManualPaused(false);
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollerRef}
        onWheel={pauseAutoScroll}
        onTouchMove={pauseAutoScroll}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) pauseAutoScroll();
        }}
        onKeyDown={(e) => {
          if (SCROLL_KEYS.has(e.key)) pauseAutoScroll();
        }}
        className="scrollbar-compact min-h-0 flex-1 overflow-y-auto rounded-[16px] border border-white/10 bg-white/5 px-5 py-4 backdrop-blur-md max-md:px-4"
        aria-label="Chord over lyrics sheet"
      >
        <div className="flex flex-col pb-12">
          {rows.map((row, rowIdx) => {
            if (row.kind === 'section') {
              return (
                <div
                  key={row.id}
                  data-section-label={row.label}
                  className={`${row.breakBefore ? 'mt-5' : 'mt-1'} px-2 text-[12px] font-semibold tracking-[0.02em] text-white/55`}
                >
                  [{row.label}]
                </div>
              );
            }

            const isRowActive = synced && rowIdx === activeRowIdx;

            if (row.kind === 'instrumental') {
              return (
                <div
                  key={row.id}
                  data-sheet-row={rowIdx}
                  data-active={isRowActive || undefined}
                  className={`${row.breakBefore ? 'mt-5' : 'mt-1'} flex flex-col gap-1.5 rounded-[10px] px-2 py-1.5 transition-colors ${
                    isRowActive ? 'bg-white/8' : ''
                  }`}
                >
                  <span className="text-[12px] font-semibold tracking-[0.02em] text-white/50">
                    [{row.label}]
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {row.chords.map((c) => {
                      const label = transposeChord(c.chord, effectiveShift, preferFlats);
                      const isChordActive = synced
                        ? c.segmentIndex === activeSegmentIndex
                        : selectedChord === c.chord;
                      return (
                        <button
                          key={`${row.id}-${c.segmentIndex}`}
                          type="button"
                          data-chord-seg={c.segmentIndex}
                          aria-current={isChordActive ? 'true' : undefined}
                          aria-label={
                            synced
                              ? `Seek to ${label} at ${formatTime(c.startSec)}`
                              : `Preview ${label} chord diagram`
                          }
                          onClick={() => {
                            if (synced) onSeek(c.startSec);
                            onSelectChord?.(c.chord);
                          }}
                          className={`rounded-[6px] px-2 py-0.5 text-[12.5px] leading-[16px] tabular-nums transition-colors ${
                            isChordActive
                              ? 'bg-white font-bold text-[#101012] shadow-[0_1px_4px_rgb(0_0_0/0.35)]'
                              : 'bg-white/14 font-semibold text-white hover:bg-white/24'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            }

            return (
              <div
                key={row.id}
                data-sheet-row={rowIdx}
                data-active={isRowActive || undefined}
                className={`${row.breakBefore ? 'mt-5' : 'mt-2'} rounded-[10px] px-2 py-1 transition-colors ${
                  isRowActive ? 'bg-white/7 text-white' : synced ? 'text-white/62 hover:text-white/88' : 'text-white/85'
                }`}
              >
                <div className="flex flex-wrap items-end gap-x-[0.38em] gap-y-2">
                  {row.words.map((word, wi) => (
                    <span key={`${row.id}-w-${wi}`} className="inline-flex flex-col items-start">
                      <span className="mb-0.5 flex h-[22px] items-center gap-1">
                        {word.chords.map((c) => {
                          const label = transposeChord(c.chord, effectiveShift, preferFlats);
                          const isChordActive = synced
                            ? c.segmentIndex === activeSegmentIndex
                            : selectedChord === c.chord;
                          return (
                            <button
                              key={`${row.id}-w-${wi}-c-${c.segmentIndex}`}
                              type="button"
                              data-chord-seg={c.segmentIndex}
                              aria-current={isChordActive ? 'true' : undefined}
                              aria-label={
                                synced
                                  ? `Seek to ${label} at ${formatTime(c.startSec)}`
                                  : `Preview ${label} chord diagram`
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                if (synced) onSeek(c.startSec);
                                onSelectChord?.(c.chord);
                              }}
                              className={`rounded-[5px] px-1.5 py-[1px] text-[12px] leading-[16px] tabular-nums transition-colors ${
                                isChordActive
                                  ? 'bg-white font-bold text-[#101012] shadow-[0_1px_4px_rgb(0_0_0/0.35)]'
                                  : c.carried
                                    ? 'bg-white/10 font-medium text-white/75 hover:bg-white/20 hover:text-white'
                                    : 'bg-white/16 font-semibold text-white hover:bg-white/26'
                              }`}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </span>
                      {synced ? (
                        <button
                          type="button"
                          onClick={() => onSeek(word.startSec)}
                          className={`cursor-pointer p-0 text-left text-[15.5px] leading-[1.32] font-medium transition-colors ${
                            isRowActive ? 'text-white' : 'text-current'
                          }`}
                        >
                          {word.text}
                        </button>
                      ) : (
                        <span className="text-left text-[15.5px] leading-[1.32] font-medium text-current">
                          {word.text}
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {synced && manualPaused && activeRowIdx >= 0 && (
        <button
          type="button"
          onClick={handleFollowSong}
          className="absolute right-4 bottom-4 rounded-pill border border-white/22 bg-[#141417]/92 px-3 py-1.5 text-[12px] font-semibold text-white shadow-[0_4px_14px_rgb(0_0_0/0.45)] transition-colors hover:bg-[#1f1f24]"
        >
          Follow song
        </button>
      )}
    </div>
  );
}
