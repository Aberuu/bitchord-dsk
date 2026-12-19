import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { GuitarDiagram } from '@/components/chords/GuitarDiagram';
import { openExternalUrl } from '@/desktop/watermark';
import { useLyrics } from '@/lyrics/useLyrics';
import { chordAnalyzer } from '@/playback/chords/chordAnalyzer';
import {
  activeRowIndex as computeActiveRowIndex,
  alignChordsToLyrics,
} from '@/playback/chords/chordLyricsAlign';
import { chordAtTime } from '@/playback/chords/chordTimeline';
import { suggestCapo, transposeChord, transposeKey } from '@/playback/chords/guitarVoicings';
import { startLiveChordDetection } from '@/playback/chords/liveChordDetector';
import type { ChordSourcePreference } from '@/playback/chords/types';
import { collectStaticChordSegments, syncUgSheetWithLyrics } from '@/playback/chords/ugLyricsSync';
import { chordSheetStore, useChordSheet } from '@/playback/chords/useChordSheet';
import { getPlayhead, usePlayer } from '@/state/player';
import { ChordLyricsSheet } from './ChordLyricsSheet';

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
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const videoId = nowPlaying?.videoId ?? null;
  const trackTitle = nowPlaying?.title ?? '';
  const trackArtist = nowPlaying?.artist ?? '';
  const trackDurationSec = nowPlaying?.durationSec ?? undefined;

  const lyricsQuery = useLyrics();
  const ugTrack = useMemo(
    () => (videoId && trackTitle ? { videoId, title: trackTitle, artist: trackArtist } : null),
    [videoId, trackTitle, trackArtist],
  );
  const ugState = useChordSheet(ugTrack);
  const analysis = useSyncExternalStore(
    (onChange) => chordAnalyzer.subscribe(onChange),
    () => chordAnalyzer.getState(videoId),
  );

  const [sourcePref, setSourcePref] = useState<ChordSourcePreference>('auto');
  const [transpose, setTranspose] = useState(0);
  const [capo, setCapo] = useState(0);
  const [voicingIndex, setVoicingIndex] = useState(0);
  const [showDiagram, setShowDiagram] = useState(true);
  const [liveChord, setLiveChord] = useState<string | null>(null);
  const [previewChord, setPreviewChord] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [activeRowIdx, setActiveRowIdx] = useState(-1);

  const progressBarRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const userScrolledAtRef = useRef(0);
  const activeIndexRef = useRef(-1);
  const activeRowIdxRef = useRef(-1);

  // Reset per-track transpose, capo, source choice, and diagram preview when track changes.
  useEffect(() => {
    setSourcePref('auto');
    setTranspose(0);
    setCapo(0);
    setVoicingIndex(0);
    setLiveChord(null);
    setPreviewChord(null);
    setActiveIndex(-1);
    setActiveRowIdx(-1);
    activeIndexRef.current = -1;
    activeRowIdxRef.current = -1;
    if (progressBarRef.current) progressBarRef.current.style.transform = 'scaleX(0)';
  }, [videoId]);

  const ugSheet = ugState.sheet;
  const usingUg = sourcePref !== 'audio' && ugState.status === 'ready' && ugSheet !== null;
  const shouldFallbackToAudio =
    sourcePref === 'audio' ||
    (sourcePref === 'auto' && (ugState.status === 'missing' || ugState.status === 'error'));

  // Skip heavy local audio decoding whenever Ultimate Guitar already provides the sheet.
  useEffect(() => {
    if (!videoId || !shouldFallbackToAudio) return;
    chordAnalyzer.request(videoId);
  }, [videoId, shouldFallbackToAudio]);

  // Engage lightweight live detection only during local audio fallback.
  useEffect(() => {
    if (!videoId || !shouldFallbackToAudio) {
      setLiveChord(null);
      return;
    }
    if (analysis.status !== 'live' && analysis.status !== 'analyzing') {
      setLiveChord(null);
      return;
    }
    return startLiveChordDetection((chord) => setLiveChord(chord));
  }, [videoId, shouldFallbackToAudio, analysis.status]);

  const lyrics = lyricsQuery.data ?? null;
  const audioData = analysis.data;

  const ugSynced = useMemo(() => {
    if (!usingUg || !ugSheet) return null;
    return syncUgSheetWithLyrics(ugSheet, lyrics, trackDurationSec ?? audioData?.durationSec);
  }, [usingUg, ugSheet, lyrics, trackDurationSec, audioData?.durationSec]);

  const audioRows = useMemo(() => {
    if (usingUg) return [];
    return alignChordsToLyrics(audioData?.segments ?? [], lyrics, audioData?.durationSec);
  }, [usingUg, audioData?.segments, lyrics, audioData?.durationSec]);

  const activeSegments = usingUg ? (ugSynced?.segments ?? []) : (audioData?.segments ?? []);
  const sheetRows = usingUg ? (ugSynced?.rows ?? []) : audioRows;
  const sheetIsSynced = usingUg ? Boolean(ugSynced?.synced) : true;

  const firstStaticUgChord = useMemo(() => {
    if (!usingUg || !ugSheet) return null;
    for (const line of ugSheet.lines) {
      if (line.kind === 'chords' && line.chords.length > 0) return line.chords[0]!;
      if (line.kind === 'lyric') {
        const found = line.words.find((w) => w.chords.length > 0)?.chords[0];
        if (found) return found;
      }
    }
    return null;
  }, [usingUg, ugSheet]);

  const capoSegments = useMemo(() => {
    if (usingUg && ugSheet) {
      return ugSynced && ugSynced.segments.length > 0
        ? ugSynced.segments
        : collectStaticChordSegments(ugSheet);
    }
    return audioData?.segments ?? [];
  }, [usingUg, ugSheet, ugSynced, audioData?.segments]);

  // Drive active chord index, lyric row, and progress bar without per-frame React renders.
  useEffect(() => {
    activeIndexRef.current = -1;
    activeRowIdxRef.current = -1;
    setActiveIndex(-1);
    setActiveRowIdx(-1);
    if (progressBarRef.current) progressBarRef.current.style.transform = 'scaleX(0)';
    if (activeSegments.length === 0) return;

    let rafId = 0;
    const tick = () => {
      const head = getPlayhead();
      const sec = head?.sec ?? 0;
      const hit = chordAtTime(activeSegments, sec);
      if (progressBarRef.current) {
        progressBarRef.current.style.transform = `scaleX(${hit.progress.toFixed(4)})`;
      }
      if (hit.index !== activeIndexRef.current) {
        activeIndexRef.current = hit.index;
        setActiveIndex(hit.index);
      }
      if (sheetRows.length > 0 && sheetIsSynced) {
        const nextRow = computeActiveRowIndex(sheetRows, sec, hit.index);
        if (nextRow !== activeRowIdxRef.current) {
          activeRowIdxRef.current = nextRow;
          setActiveRowIdx(nextRow);
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [activeSegments, sheetRows, sheetIsSynced]);

  const activeSegment = activeIndex >= 0 ? activeSegments[activeIndex] ?? null : null;
  const rawActiveChord =
    usingUg && !sheetIsSynced
      ? (previewChord ?? firstStaticUgChord ?? 'N.C.')
      : (activeSegment?.chord ?? (usingUg ? (firstStaticUgChord ?? 'N.C.') : (liveChord ?? 'N.C.')));

  useEffect(() => {
    setVoicingIndex(0);
  }, [rawActiveChord, transpose, capo, ugSheet?.url]);

  // Keep the active chord pill visible in the fallback timestamp grid unless user scrolled recently.
  useEffect(() => {
    if (variant !== 'full' || sheetRows.length > 0 || activeIndex < 0) return;
    if (Date.now() - userScrolledAtRef.current < 3000) return;
    const container = timelineRef.current;
    const el = container?.querySelector<HTMLElement>(`[data-chord-idx="${activeIndex}"]`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [activeIndex, sheetRows.length, variant]);

  const baseKey = usingUg ? ugSheet?.key ?? null : audioData?.key ?? null;
  const baseScale = usingUg ? ugSheet?.scale ?? 'major' : audioData?.scale ?? 'major';

  const keyInfo = useMemo(() => {
    if (!baseKey) return null;
    return transposeKey(baseKey, baseScale, transpose);
  }, [baseKey, baseScale, transpose]);

  const preferFlats = keyInfo?.preferFlats ?? false;
  const effectiveShift = transpose - capo;
  const displayChord = useMemo(
    () => transposeChord(rawActiveChord, effectiveShift, preferFlats),
    [rawActiveChord, effectiveShift, preferFlats],
  );
  const extraVoicings = usingUg ? ugSheet?.applicature : undefined;

  const upcomingChords = useMemo(() => {
    if (!activeSegment || activeSegments.length === 0) return [];
    const list: string[] = [];
    let prev = activeSegment.chord;
    for (let i = activeIndex + 1; i < activeSegments.length && list.length < 2; i++) {
      const candidate = activeSegments[i]!;
      if (candidate.chord === 'N.C.' || candidate.chord === prev) continue;
      list.push(transposeChord(candidate.chord, effectiveShift, preferFlats));
      prev = candidate.chord;
    }
    return list;
  }, [activeIndex, activeSegment, activeSegments, effectiveShift, preferFlats]);

  const smartCapo = useMemo(() => {
    if (capoSegments.length === 0) return null;
    return suggestCapo(capoSegments, transpose);
  }, [capoSegments, transpose]);

  const statusLabel = usingUg
    ? sheetIsSynced
      ? 'UG Synced'
      : 'Ultimate Guitar'
    : ugState.status === 'loading' && sourcePref !== 'audio'
      ? 'Searching UG...'
      : analysis.status === 'ready'
        ? 'Audio'
        : analysis.status === 'analyzing'
          ? 'Analyzing'
          : analysis.status === 'live'
            ? 'Live listen'
            : 'Waiting';

  const isLoadingIndicator =
    (sourcePref !== 'audio' && ugState.status === 'loading') ||
    (shouldFallbackToAudio && analysis.status === 'analyzing');

  const showNonStandardTuning =
    usingUg && ugSheet?.tuning && ugSheet.tuning !== 'E A D G B E';

  const stepTranspose = (delta: number) =>
    setTranspose((prev) => Math.max(MIN_TRANSPOSE, Math.min(MAX_TRANSPOSE, prev + delta)));
  const stepCapo = (delta: number) =>
    setCapo((prev) => Math.max(MIN_CAPO, Math.min(MAX_CAPO, prev + delta)));

  const handleToggleSource = () => {
    if (usingUg) {
      setSourcePref('audio');
    } else if (ugState.status === 'ready' && ugSheet) {
      setSourcePref('ultimate-guitar');
    }
  };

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
          <GuitarDiagram chord={displayChord} size="compact" extraVoicings={extraVoicings} />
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
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden text-white">
      {/* Header: Key, source toggle, tuning badge, Diagram toggle, and "With lyrics" */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate type-title-3-emphasized text-white">
            {keyInfo ? `Key: ${keyInfo.key} ${keyInfo.scale}` : 'Guitar Chords'}
          </span>
          {transpose !== 0 && (
            <span className="rounded-[6px] bg-white/12 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-white/85">
              {formatShift(transpose)} st
            </span>
          )}
          {ugState.status === 'ready' && ugSheet ? (
            <button
              type="button"
              aria-label={usingUg ? 'Switch chord source to Audio analysis' : 'Switch chord source to Ultimate Guitar'}
              title={usingUg ? 'Using Ultimate Guitar. Click to switch to Audio analysis.' : 'Using Audio analysis. Click to switch to Ultimate Guitar.'}
              onClick={handleToggleSource}
              className="inline-flex items-center gap-1.5 rounded-pill border border-white/14 bg-white/8 px-2 py-0.5 text-[11px] font-medium text-white/80 transition-colors hover:bg-white/16 hover:text-white"
            >
              {isLoadingIndicator && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}
              {statusLabel}
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-pill border border-white/14 bg-white/8 px-2 py-0.5 text-[11px] font-medium text-white/75">
              {isLoadingIndicator && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}
              {statusLabel}
            </span>
          )}
          {showNonStandardTuning && (
            <span className="rounded-[6px] border border-white/12 bg-white/6 px-1.5 py-0.5 text-[11px] font-medium text-white/65 tabular-nums">
              {ugSheet.tuning}
            </span>
          )}
          {ugState.status === 'error' && ugTrack && (
            <button
              type="button"
              aria-label="Retry Ultimate Guitar search"
              title={ugState.error ?? 'Ultimate Guitar lookup failed'}
              onClick={() => {
                setSourcePref('auto');
                chordSheetStore.request(ugTrack, true);
              }}
              className="inline-flex items-center gap-1 rounded-[7px] border border-white/14 bg-white/8 px-2 py-0.5 text-[11px] font-medium text-white/75 transition-colors hover:bg-white/16 hover:text-white"
            >
              <RefreshCw size={11} aria-hidden="true" />
              Retry UG
            </button>
          )}
        </div>

        <div className="flex flex-none items-center gap-1.5">
          <button
            type="button"
            aria-pressed={showDiagram}
            aria-label={showDiagram ? 'Hide chord diagram' : 'Show chord diagram'}
            onClick={() => setShowDiagram((on) => !on)}
            className="inline-flex h-8 items-center gap-1 rounded-[9px] border border-white/14 bg-white/8 px-2.5 type-callout-medium text-white/85 transition-colors hover:bg-white/16 hover:text-white"
          >
            {showDiagram ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
            Diagram
          </button>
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
      </div>

      {/* Transpose, Capo, Smart Capo, UG version picker, and source link */}
      <div className="flex flex-wrap items-center gap-1.5">
        <div
          className="inline-flex items-center gap-0.5 rounded-[10px] border border-white/12 bg-white/8 px-1 py-1"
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
            className="min-w-[30px] rounded-[7px] px-1 py-0.5 text-center type-callout-emphasized tabular-nums text-white transition-colors hover:bg-white/12"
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
          className="inline-flex items-center gap-0.5 rounded-[10px] border border-white/12 bg-white/8 px-1 py-1"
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
            className="min-w-[24px] rounded-[7px] px-1 py-0.5 text-center type-callout-emphasized tabular-nums text-white transition-colors hover:bg-white/12"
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
            title={`${smartCapo.easyPercent}% open chord shapes`}
            onClick={() => setCapo(smartCapo.capo)}
            className="h-8 rounded-[9px] border border-white/18 bg-white/12 px-2.5 text-[12px] font-medium whitespace-nowrap text-white transition-colors hover:bg-white/20"
          >
            Use Capo {smartCapo.capo}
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

        {usingUg && ugSheet && ugSheet.alternatives.length > 1 && ugTrack && (
          <label className="inline-flex items-center">
            <span className="sr-only">Ultimate Guitar tab version</span>
            <select
              aria-label="Ultimate Guitar tab version"
              value={ugSheet.url}
              onChange={(e) => {
                setPreviewChord(null);
                void chordSheetStore.selectVersion(ugTrack, e.target.value);
              }}
              className="h-8 rounded-[9px] border border-white/12 bg-white/8 pl-2 pr-2.5 text-[12px] font-medium text-white/85 outline-none transition-colors hover:bg-white/14 focus-visible:ring-2 focus-visible:ring-white/40"
            >
              {ugSheet.alternatives.map((alt) => {
                const ratingText = alt.rating > 0 ? ` (${alt.rating.toFixed(1)})` : '';
                return (
                  <option key={alt.url} value={alt.url} className="bg-[#18181b] text-white">
                    v{alt.version}{ratingText}
                  </option>
                );
              })}
            </select>
          </label>
        )}

        {usingUg && ugSheet && (
          <button
            type="button"
            aria-label="Open tab on Ultimate Guitar"
            title="Open tab on Ultimate Guitar"
            onClick={() => void openExternalUrl(ugSheet.url)}
            className="grid size-8 flex-none place-items-center rounded-[9px] border border-white/10 bg-white/6 text-white/70 transition-colors hover:bg-white/14 hover:text-white"
          >
            <ExternalLink size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Collapsible compact hero chord stage + SVG fretboard */}
      {showDiagram && (
        <div className="flex flex-none items-center justify-between gap-4 rounded-[16px] border border-white/12 bg-white/7 px-5 py-3.5 backdrop-blur-md max-md:px-4 max-md:py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span className="text-[10.5px] font-semibold tracking-[0.06em] text-white/55 uppercase">
              {usingUg && !sheetIsSynced ? 'Selected chord' : 'Current chord'}
            </span>
            <div className="text-[44px] leading-none font-bold tracking-[-0.03em] text-white tabular-nums max-md:text-[36px]">
              {displayChord}
            </div>
            <div className="mt-0.5 h-1 w-full max-w-[210px] flex-none overflow-hidden rounded-[2px] bg-white/16" aria-hidden="true">
              <div
                ref={progressBarRef}
                className="size-full origin-left bg-white/85 transition-transform duration-75"
                style={{ transform: 'scaleX(0)' }}
              />
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 type-callout text-white/65">
              {usingUg && !sheetIsSynced ? (
                <span>
                  Click any chord below to preview its diagram.
                </span>
              ) : upcomingChords.length > 0 ? (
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
              ) : isLoadingIndicator ? (
                <span>{usingUg || sourcePref !== 'audio' ? 'Searching Ultimate Guitar...' : 'Analyzing audio for synced chords...'}</span>
              ) : analysis.status === 'live' && !usingUg ? (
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
              extraVoicings={extraVoicings}
            />
          </div>
        </div>
      )}

      {/* Primary Chord-over-Lyrics sheet; falls back to timestamp grid when track has no lyrics */}
      {sheetRows.length > 0 ? (
        <ChordLyricsSheet
          rows={sheetRows}
          activeSegmentIndex={activeIndex}
          activeRowIdx={activeRowIdx}
          effectiveShift={effectiveShift}
          preferFlats={preferFlats}
          synced={sheetIsSynced}
          selectedChord={usingUg && !sheetIsSynced ? rawActiveChord : null}
          onSelectChord={(raw) => setPreviewChord(raw)}
          onSeek={(sec) => usePlayer.getState().seek(sec)}
        />
      ) : (
        <div
          ref={timelineRef}
          onScroll={() => {
            userScrolledAtRef.current = Date.now();
          }}
          className="scrollbar-compact min-h-0 flex-1 overflow-y-auto pr-1"
          aria-label="Chord progression timeline"
        >
          {activeSegments.length > 0 ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(78px,1fr))] gap-2 pb-4">
              {activeSegments.map((seg, idx) => {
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
              {isLoadingIndicator ? (
                <>
                  <Loader2 size={18} className="animate-spin text-white/75" aria-hidden="true" />
                  <p className="mt-2 type-callout">
                    {sourcePref !== 'audio' && ugState.status === 'loading'
                      ? 'Searching Ultimate Guitar for chord sheet...'
                      : 'Building synced chord timeline locally...'}
                  </p>
                </>
              ) : (
                <p className="type-callout">
                  Live chord detection is active. Full Chord-over-Lyrics appears for tracks found on Ultimate Guitar or eligible for local decoding.
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
