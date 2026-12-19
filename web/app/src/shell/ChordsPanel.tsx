import { Loader2, Maximize2, Minus, Plus, Quote, RotateCcw, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { GuitarDiagram } from '@/components/chords/GuitarDiagram';
import { chordAnalyzer } from '@/playback/chords/chordAnalyzer';
import { chordAtTime } from '@/playback/chords/chordTimeline';
import { suggestCapo, transposeChord, transposeKey } from '@/playback/chords/guitarVoicings';
import { startLiveChordDetection } from '@/playback/chords/liveChordDetector';
import { getPlayhead, usePlayer } from '@/state/player';

const MIN_TRANSPOSE = -6;
const MAX_TRANSPOSE = 6;
const MIN_CAPO = 0;
const MAX_CAPO = 7;

function formatTime(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatShift(semitones: number): string {
  if (semitones > 0) return `+${semitones}`;
  return String(semitones);
}

export interface ChordsPanelProps {
  variant: 'full' | 'strip';
  onToggleWithLyrics?: () => void;
  onExpand?: () => void;
  onClose?: () => void;
}

export function ChordsPanel({
  variant,
  onToggleWithLyrics,
  onExpand,
  onClose,
}: ChordsPanelProps) {
  const videoId = usePlayer((s) => s.nowPlaying?.videoId ?? null);
  const analysis = useSyncExternalStore(
    (onChange) => chordAnalyzer.subscribe(onChange),
    () => chordAnalyzer.getState(videoId),
  );

  const [transpose, setTranspose] = useState(0);
  const [capo, setCapo] = useState(0);
  const [voicingIndex, setVoicingIndex] = useState(0);
  const [liveChord, setLiveChord] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  const progressBarRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const userScrolledAtRef = useRef(0);
  const activeIndexRef = useRef(-1);

  // Reset per-track transpose, capo, and voicing state when the track changes.
  useEffect(() => {
    setTranspose(0);
    setCapo(0);
    setVoicingIndex(0);
    setLiveChord(null);
    setActiveIndex(-1);
    activeIndexRef.current = -1;
    if (progressBarRef.current) progressBarRef.current.style.transform = 'scaleX(0)';
    if (videoId) chordAnalyzer.request(videoId);
  }, [videoId]);

  // Engage lightweight live detection while analyzing or on SABR-only tracks.
  useEffect(() => {
    if (!videoId) return;
    if (analysis.status !== 'live' && analysis.status !== 'analyzing') {
      setLiveChord(null);
      return;
    }
    return startLiveChordDetection((chord) => setLiveChord(chord));
  }, [videoId, analysis.status]);

  const data = analysis.data;
  const segments = data?.segments ?? [];

  // Drive active chord index and progress bar from playback time without per-frame React renders.
  useEffect(() => {
    if (segments.length === 0) return;
    let rafId = 0;
    const tick = () => {
      const head = getPlayhead();
      const sec = head?.sec ?? 0;
      const hit = chordAtTime(segments, sec);
      if (progressBarRef.current) {
        progressBarRef.current.style.transform = `scaleX(${hit.progress.toFixed(4)})`;
      }
      if (hit.index !== activeIndexRef.current) {
        activeIndexRef.current = hit.index;
        setActiveIndex(hit.index);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [segments]);

  const activeSegment = activeIndex >= 0 ? segments[activeIndex] ?? null : null;
  const rawActiveChord = activeSegment?.chord ?? liveChord ?? 'N.C.';

  // Reset voicing selector whenever the displayed chord changes.
  useEffect(() => {
    setVoicingIndex(0);
  }, [rawActiveChord, transpose, capo]);

  // Smoothly keep the active chord pill inside the timeline viewport unless the user scrolled recently.
  useEffect(() => {
    if (variant !== 'full' || activeIndex < 0) return;
    if (Date.now() - userScrolledAtRef.current < 3000) return;
    const container = timelineRef.current;
    const el = container?.querySelector<HTMLElement>(`[data-chord-idx="${activeIndex}"]`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [activeIndex, variant]);

  const keyInfo = useMemo(() => {
    if (!data) return null;
    return transposeKey(data.key, data.scale, transpose);
  }, [data, transpose]);

  const preferFlats = keyInfo?.preferFlats ?? false;
  const effectiveShift = transpose - capo;
  const displayChord = useMemo(
    () => transposeChord(rawActiveChord, effectiveShift, preferFlats),
    [rawActiveChord, effectiveShift, preferFlats],
  );

  const upcomingChords = useMemo(() => {
    if (!activeSegment || segments.length === 0) return [];
    const list: string[] = [];
    let prev = activeSegment.chord;
    for (let i = activeIndex + 1; i < segments.length && list.length < 2; i++) {
      const candidate = segments[i]!;
      if (candidate.chord === 'N.C.' || candidate.chord === prev) continue;
      list.push(transposeChord(candidate.chord, effectiveShift, preferFlats));
      prev = candidate.chord;
    }
    return list;
  }, [activeIndex, activeSegment, segments, effectiveShift, preferFlats]);

  const smartCapo = useMemo(() => {
    if (!data) return null;
    return suggestCapo(data.segments, transpose);
  }, [data, transpose]);

  const statusLabel =
    analysis.status === 'ready'
      ? 'Synced'
      : analysis.status === 'analyzing'
        ? 'Analyzing'
        : analysis.status === 'live'
          ? 'Live listen'
          : 'Waiting';

  const stepTranspose = (delta: number) =>
    setTranspose((prev) => Math.max(MIN_TRANSPOSE, Math.min(MAX_TRANSPOSE, prev + delta)));
  const stepCapo = (delta: number) =>
    setCapo((prev) => Math.max(MIN_CAPO, Math.min(MAX_CAPO, prev + delta)));

  if (!videoId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 text-center text-white/65">
        <p className="type-title-3-emphasized text-white">No song playing</p>
        <p className="mt-1 type-callout">Play a track to see its guitar chords.</p>
      </div>
    );
  }

  if (variant === 'strip') {
    return (
      <div
        className="flex items-center gap-3 rounded-[14px] border border-white/12 bg-white/8 px-3.5 py-2.5 text-white backdrop-blur-md"
        aria-label="Compact guitar chords"
      >
        <div className="flex-none">
          <GuitarDiagram chord={displayChord} size="compact" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex items-baseline gap-2.5">
            <span className="text-[24px] leading-none font-bold tracking-[-0.02em] tabular-nums">
              {displayChord === 'N.C.' ? 'N.C.' : displayChord}
            </span>
            {upcomingChords.length > 0 && (
              <span className="truncate type-callout text-white/65">
                Next: {upcomingChords.join(', ')}
              </span>
            )}
          </div>
          <div className="h-1 w-full overflow-hidden rounded-full bg-white/14" aria-hidden="true">
            <div
              ref={progressBarRef}
              className="size-full origin-left bg-white/80 transition-transform duration-75"
              style={{ transform: 'scaleX(0)' }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2 type-caption-2 text-white/60 tabular-nums">
            <span>{statusLabel}</span>
            {keyInfo && (
              <span>
                Key {keyInfo.key} {keyInfo.scale}
              </span>
            )}
            {transpose !== 0 && <span>Transpose {formatShift(transpose)}</span>}
            {capo > 0 && <span>Capo {capo}</span>}
          </div>
        </div>
        <div className="flex flex-none items-center gap-1">
          <button
            type="button"
            aria-label="Transpose down"
            disabled={transpose <= MIN_TRANSPOSE}
            onClick={() => stepTranspose(-1)}
            className="grid size-7 place-items-center rounded-[8px] text-white/75 transition-colors hover:bg-white/14 hover:text-white disabled:opacity-35"
          >
            <Minus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Transpose up"
            disabled={transpose >= MAX_TRANSPOSE}
            onClick={() => stepTranspose(1)}
            className="grid size-7 place-items-center rounded-[8px] text-white/75 transition-colors hover:bg-white/14 hover:text-white disabled:opacity-35"
          >
            <Plus size={14} aria-hidden="true" />
          </button>
          {onExpand && (
            <button
              type="button"
              aria-label="Open full chords panel"
              title="Expand guitar chords"
              onClick={onExpand}
              className="grid size-7 place-items-center rounded-[8px] text-white/75 transition-colors hover:bg-white/14 hover:text-white"
            >
              <Maximize2 size={14} aria-hidden="true" />
            </button>
          )}
          {onClose && (
            <button
              type="button"
              aria-label="Hide chords strip"
              title="Hide chords strip"
              onClick={onClose}
              className="grid size-7 place-items-center rounded-[8px] text-white/75 transition-colors hover:bg-white/14 hover:text-white"
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden text-white">
      {/* Header: Key, status, and "With lyrics" toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="truncate type-title-3-emphasized text-white">
            {keyInfo ? `Key: ${keyInfo.key} ${keyInfo.scale}` : 'Guitar Chords'}
          </span>
          {transpose !== 0 && (
            <span className="rounded-[6px] bg-white/12 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-white/85">
              {formatShift(transpose)} st
            </span>
          )}
          <span className="inline-flex items-center gap-1.5 rounded-pill border border-white/14 bg-white/8 px-2 py-0.5 text-[11px] font-medium text-white/75">
            {analysis.status === 'analyzing' && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}
            {statusLabel}
          </span>
        </div>

        {onToggleWithLyrics && (
          <button
            type="button"
            onClick={onToggleWithLyrics}
            className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-white/14 bg-white/10 px-2.5 type-callout-medium text-white/85 transition-colors hover:bg-white/18 hover:text-white"
          >
            <Quote size={13} aria-hidden="true" />
            With lyrics
          </button>
        )}
      </div>

      {/* Transpose & Capo controls */}
      <div className="flex flex-wrap items-center gap-2">
        <div
          className="inline-flex items-center gap-1 rounded-[10px] border border-white/12 bg-white/8 px-1.5 py-1"
          role="group"
          aria-label="Transpose chords"
        >
          <span className="px-1.5 text-[11px] font-medium text-white/60">Transpose</span>
          <button
            type="button"
            aria-label="Transpose down"
            disabled={transpose <= MIN_TRANSPOSE}
            onClick={() => stepTranspose(-1)}
            className="grid size-6 place-items-center rounded-[7px] text-white/80 transition-colors hover:bg-white/16 hover:text-white disabled:opacity-35"
          >
            <Minus size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Reset transpose"
            title="Click to reset transpose"
            onClick={() => setTranspose(0)}
            className="min-w-[34px] rounded-[7px] px-1.5 py-0.5 text-center type-callout-emphasized tabular-nums text-white transition-colors hover:bg-white/12"
          >
            {formatShift(transpose)}
          </button>
          <button
            type="button"
            aria-label="Transpose up"
            disabled={transpose >= MAX_TRANSPOSE}
            onClick={() => stepTranspose(1)}
            className="grid size-6 place-items-center rounded-[7px] text-white/80 transition-colors hover:bg-white/16 hover:text-white disabled:opacity-35"
          >
            <Plus size={13} aria-hidden="true" />
          </button>
        </div>

        <div
          className="inline-flex items-center gap-1 rounded-[10px] border border-white/12 bg-white/8 px-1.5 py-1"
          role="group"
          aria-label="Capo position"
        >
          <span className="px-1.5 text-[11px] font-medium text-white/60">Capo</span>
          <button
            type="button"
            aria-label="Capo down"
            disabled={capo <= MIN_CAPO}
            onClick={() => stepCapo(-1)}
            className="grid size-6 place-items-center rounded-[7px] text-white/80 transition-colors hover:bg-white/16 hover:text-white disabled:opacity-35"
          >
            <Minus size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Reset capo"
            title="Click to remove capo"
            onClick={() => setCapo(0)}
            className="min-w-[28px] rounded-[7px] px-1.5 py-0.5 text-center type-callout-emphasized tabular-nums text-white transition-colors hover:bg-white/12"
          >
            {capo}
          </button>
          <button
            type="button"
            aria-label="Capo up"
            disabled={capo >= MAX_CAPO}
            onClick={() => stepCapo(1)}
            className="grid size-6 place-items-center rounded-[7px] text-white/80 transition-colors hover:bg-white/16 hover:text-white disabled:opacity-35"
          >
            <Plus size={13} aria-hidden="true" />
          </button>
        </div>

        {smartCapo && capo !== smartCapo.capo && (
          <button
            type="button"
            onClick={() => setCapo(smartCapo.capo)}
            className="rounded-[10px] border border-white/18 bg-white/12 px-2.5 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-white/20"
          >
            Use Capo {smartCapo.capo} ({smartCapo.easyPercent}% open)
          </button>
        )}

        {(transpose !== 0 || capo !== 0) && (
          <button
            type="button"
            aria-label="Reset transpose and capo"
            title="Reset transpose and capo"
            onClick={() => {
              setTranspose(0);
              setCapo(0);
            }}
            className="grid size-8 flex-none place-items-center rounded-[9px] border border-white/10 bg-white/6 text-white/70 transition-colors hover:bg-white/14 hover:text-white"
          >
            <RotateCcw size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Hero active chord stage + SVG fretboard */}
      <div className="flex flex-none items-center justify-between gap-4 rounded-[18px] border border-white/12 bg-white/7 px-6 py-5 backdrop-blur-md max-md:px-4 max-md:py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <span className="text-[11px] font-semibold tracking-[0.06em] text-white/55 uppercase">
            Current chord
          </span>
          <div className="text-[52px] leading-none font-bold tracking-[-0.03em] text-white tabular-nums max-md:text-[42px]">
            {displayChord}
          </div>
          <div className="mt-1 h-1 w-full max-w-[220px] flex-none overflow-hidden rounded-[2px] bg-white/16" aria-hidden="true">
            <div
              ref={progressBarRef}
              className="size-full origin-left bg-white/85 transition-transform duration-75"
              style={{ transform: 'scaleX(0)' }}
            />
          </div>
          <div className="mt-1 flex items-center gap-2 type-callout text-white/65">
            {upcomingChords.length > 0 ? (
              <>
                <span>Next:</span>
                {upcomingChords.map((chord, idx) => (
                  <span
                    key={`${chord}-${idx}`}
                    className="rounded-[7px] border border-white/12 bg-white/10 px-2 py-0.5 font-semibold text-white/90"
                  >
                    {chord}
                  </span>
                ))}
              </>
            ) : analysis.status === 'analyzing' ? (
              <span>Analyzing audio for full synced timeline...</span>
            ) : analysis.status === 'live' ? (
              <span>Listening live from the audio output.</span>
            ) : (
              <span>End of progression</span>
            )}
          </div>
        </div>

        <div className="flex-none">
          <GuitarDiagram
            chord={displayChord}
            voicingIndex={voicingIndex}
            onChangeVoicing={setVoicingIndex}
            size="full"
          />
        </div>
      </div>

      {/* Synced clickable progression timeline */}
      <div
        ref={timelineRef}
        onScroll={() => {
          userScrolledAtRef.current = Date.now();
        }}
        className="scrollbar-compact min-h-0 flex-1 overflow-y-auto pr-1"
        aria-label="Chord progression timeline"
      >
        {segments.length > 0 ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(78px,1fr))] gap-2 pb-4">
            {segments.map((seg, idx) => {
              const label = transposeChord(seg.chord, effectiveShift, preferFlats);
              const isActive = idx === activeIndex;
              return (
                <button
                  key={`${seg.startSec}-${idx}`}
                  type="button"
                  data-chord-idx={idx}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => usePlayer.getState().seek(seg.startSec)}
                  className={`flex flex-col items-start gap-0.5 rounded-[11px] border px-2.5 py-2 text-left transition-colors ${
                    isActive
                      ? 'border-white/35 bg-white/22 text-white'
                      : 'border-white/10 bg-white/7 text-white/75 hover:bg-white/14 hover:text-white'
                  }`}
                >
                  <span className="text-[10px] font-medium text-white/55 tabular-nums">
                    {formatTime(seg.startSec)}
                  </span>
                  <span className="truncate text-[16px] leading-tight font-semibold">
                    {label}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex h-full min-h-[96px] flex-col items-center justify-center rounded-[14px] border border-white/10 bg-white/4 px-5 text-center text-white/60">
            {analysis.status === 'analyzing' ? (
              <>
                <Loader2 size={18} className="animate-spin text-white/75" aria-hidden="true" />
                <p className="mt-2 type-callout">Building synced chord timeline locally...</p>
              </>
            ) : (
              <p className="type-callout">
                Live chord detection is active. Full seekable timeline appears for tracks that allow local decoding.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
