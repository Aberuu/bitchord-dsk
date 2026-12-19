import { endMs, hasKnownEnd, isGap, type LyricLine } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import type { AlignedChord, AlignedWord, ChordSheetRow } from './chordLyricsAlign';
import type { ChordSegment, WebChordSheet } from './types';

const MATCH_LOOKAHEAD = 12;
const MATCH_THRESHOLD = 0.45;
const JUMP_PENALTY = 0.015;
const MIN_SEGMENT_SEC = 0.25;

export interface UgSyncedSheet {
  rows: ChordSheetRow[];
  segments: ChordSegment[];
  synced: boolean;
}

function normalizeLyricText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function diceTokenSimilarity(a: string, b: string): number {
  const na = normalizeLyricText(a);
  const nb = normalizeLyricText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    const shorter = Math.min(na.length, nb.length);
    const longer = Math.max(na.length, nb.length);
    if (shorter >= 6) return Math.max(0.75, shorter / longer);
  }
  const ta = na.split(' ').filter(Boolean);
  const tb = nb.split(' ').filter(Boolean);
  if (ta.length === 0 || tb.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const tok of ta) counts.set(tok, (counts.get(tok) ?? 0) + 1);
  let overlap = 0;
  for (const tok of tb) {
    const left = counts.get(tok) ?? 0;
    if (left > 0) {
      overlap += 1;
      counts.set(tok, left - 1);
    }
  }
  return (2 * overlap) / (ta.length + tb.length);
}

interface TimedLyricWindow {
  line: LyricLine;
  startSec: number;
  endSec: number;
}

function buildTimedWindows(lyrics: LyricsResult, durationSec?: number): TimedLyricWindow[] {
  const sung = lyrics.lines
    .filter((l) => !isGap(l) && l.text.trim().length > 0)
    .sort((a, b) => a.timeMs - b.timeMs);

  const fallbackTotal =
    durationSec && durationSec > 0
      ? durationSec
      : sung.length > 0
        ? sung[sung.length - 1]!.timeMs / 1000 + 8
        : 0;

  return sung.map((line, i) => {
    const startSec = Math.max(0, line.timeMs / 1000);
    const knownEnd = hasKnownEnd(line) ? endMs(line) / 1000 : null;
    const nextStart = sung[i + 1] ? Math.max(startSec, sung[i + 1]!.timeMs / 1000) : null;
    let endSec: number;
    if (knownEnd !== null && knownEnd > startSec) {
      endSec = nextStart !== null ? Math.min(knownEnd, nextStart) : knownEnd;
    } else if (nextStart !== null) {
      endSec = Math.max(startSec + 0.4, nextStart);
    } else {
      endSec = Math.max(startSec + 3.5, fallbackTotal);
    }
    return { line, startSec, endSec };
  });
}

function buildStaticSheet(sheet: WebChordSheet): UgSyncedSheet {
  const rows: ChordSheetRow[] = [];
  let segIdx = 0;
  let pendingSection: string | null = null;
  let hasContent = false;

  for (let i = 0; i < sheet.lines.length; i++) {
    const line = sheet.lines[i]!;
    if (line.kind === 'section') {
      pendingSection = line.label;
      continue;
    }
    if (line.kind === 'chords') {
      const chords: AlignedChord[] = line.chords.map((chord) => ({
        segmentIndex: segIdx++,
        chord,
        startSec: 0,
        endSec: 0,
      }));
      rows.push({
        kind: 'instrumental',
        id: `ug-inst-${i}`,
        label: pendingSection ?? 'Chords',
        startSec: 0,
        endSec: 0,
        chords,
        breakBefore: hasContent,
      });
      pendingSection = null;
      hasContent = true;
      continue;
    }

    if (pendingSection) {
      rows.push({
        kind: 'section',
        id: `ug-sec-${i}`,
        label: pendingSection,
        startSec: 0,
        endSec: 0,
        breakBefore: hasContent,
      });
      pendingSection = null;
    }

    const words: AlignedWord[] = line.words.map((w) => ({
      text: w.text,
      startSec: 0,
      endSec: 0,
      chords: w.chords.map((chord) => ({
        segmentIndex: segIdx++,
        chord,
        startSec: 0,
        endSec: 0,
      })),
    }));
    rows.push({
      kind: 'lyric',
      id: `ug-line-${i}`,
      startSec: 0,
      endSec: 0,
      words,
      breakBefore: false,
    });
    hasContent = true;
  }

  return { rows, segments: [], synced: false };
}

/** Extracts flat equal-weight chord segments so Smart Capo can score unsynced UG sheets. */
export function collectStaticChordSegments(sheet: WebChordSheet): ChordSegment[] {
  const out: ChordSegment[] = [];
  let t = 0;
  for (const line of sheet.lines) {
    if (line.kind === 'chords') {
      for (const chord of line.chords) {
        out.push({ startSec: t, endSec: t + 1, chord, confidence: 1 });
        t += 1;
      }
    } else if (line.kind === 'lyric') {
      for (const w of line.words) {
        for (const chord of w.chords) {
          out.push({ startSec: t, endSec: t + 1, chord, confidence: 1 });
          t += 1;
        }
      }
    }
  }
  return out;
}

function wordTimesForLine(
  ugWords: string[],
  startSec: number,
  endSec: number,
  matchedLine: LyricLine | null,
): { startSec: number; endSec: number }[] {
  const count = ugWords.length;
  if (count === 0) return [];

  if (matchedLine && matchedLine.words.length > 0) {
    const syncedWords = matchedLine.words;
    return ugWords.map((_, idx) => {
      const mappedIdx =
        syncedWords.length === count
          ? idx
          : Math.min(syncedWords.length - 1, Math.floor((idx / count) * syncedWords.length));
      const sw = syncedWords[mappedIdx]!;
      return {
        startSec: Math.max(0, sw.startMs / 1000),
        endSec: Math.max(sw.startMs / 1000 + 0.1, sw.endMs / 1000),
      };
    });
  }

  const span = Math.max(0.2, endSec - startSec);
  const totalChars = ugWords.reduce((sum, tok) => sum + tok.length, 0) + Math.max(0, count - 1);
  let cursor = 0;
  return ugWords.map((tok, idx) => {
    const fracStart = cursor / Math.max(1, totalChars);
    cursor += tok.length + (idx < count - 1 ? 1 : 0);
    const fracEnd = cursor / Math.max(1, totalChars);
    return {
      startSec: startSec + fracStart * span,
      endSec: startSec + fracEnd * span,
    };
  });
}

/**
 * Aligns an Ultimate Guitar chord sheet chronologically against synced lyrics so
 * playback tracking, auto-scroll, and click-to-seek follow the exact web chords.
 */
export function syncUgSheetWithLyrics(
  sheet: WebChordSheet,
  lyrics: LyricsResult | null,
  durationSec?: number,
): UgSyncedSheet {
  if (!lyrics || !lyrics.synced || lyrics.lines.length === 0) {
    return buildStaticSheet(sheet);
  }

  const timedWindows = buildTimedWindows(lyrics, durationSec);
  if (timedWindows.length === 0) return buildStaticSheet(sheet);

  const lyricIndices: number[] = [];
  for (let i = 0; i < sheet.lines.length; i++) {
    if (sheet.lines[i]!.kind === 'lyric') lyricIndices.push(i);
  }
  if (lyricIndices.length === 0) return buildStaticSheet(sheet);

  // Monotonic lookahead alignment keeps repeated choruses bound to their own occurrences.
  const matchedByLineIdx = new Map<number, TimedLyricWindow>();
  const matchedPositions: { sheetIdx: number; win: TimedLyricWindow }[] = [];
  let cursor = 0;

  for (const lineIdx of lyricIndices) {
    const line = sheet.lines[lineIdx]!;
    if (line.kind !== 'lyric') continue;
    const upper = Math.min(timedWindows.length - 1, cursor + MATCH_LOOKAHEAD);
    let bestWinIdx = -1;
    let bestScore = -Infinity;

    for (let k = cursor; k <= upper; k++) {
      const sim = diceTokenSimilarity(line.text, timedWindows[k]!.line.text);
      if (sim < MATCH_THRESHOLD) continue;
      const score = sim - (k - cursor) * JUMP_PENALTY;
      if (score > bestScore) {
        bestScore = score;
        bestWinIdx = k;
      }
    }

    if (bestWinIdx >= 0) {
      const win = timedWindows[bestWinIdx]!;
      matchedByLineIdx.set(lineIdx, win);
      matchedPositions.push({ sheetIdx: lineIdx, win });
      cursor = bestWinIdx + 1;
    }
  }

  if (matchedPositions.length < 2) {
    return buildStaticSheet(sheet);
  }

  const lastTimedEnd = timedWindows[timedWindows.length - 1]!.endSec;
  const totalDur = Math.max(durationSec ?? 0, lastTimedEnd);

  // Compute start/end timestamps for every sheet line via anchor interpolation.
  const lineSpans = new Map<number, { startSec: number; endSec: number; matched: LyricLine | null }>();
  for (const anchor of matchedPositions) {
    lineSpans.set(anchor.sheetIdx, {
      startSec: anchor.win.startSec,
      endSec: anchor.win.endSec,
      matched: anchor.win.line,
    });
  }

  const findPrevAnchor = (idx: number) => {
    for (let p = matchedPositions.length - 1; p >= 0; p--) {
      if (matchedPositions[p]!.sheetIdx < idx) return matchedPositions[p]!;
    }
    return null;
  };
  const findNextAnchor = (idx: number) => {
    for (const a of matchedPositions) {
      if (a.sheetIdx > idx) return a;
    }
    return null;
  };

  for (let i = 0; i < sheet.lines.length; i++) {
    if (lineSpans.has(i)) continue;
    const line = sheet.lines[i]!;
    if (line.kind === 'section') continue;

    const prev = findPrevAnchor(i);
    const next = findNextAnchor(i);

    if (prev && next) {
      const gapLines = sheet.lines
        .slice(prev.sheetIdx + 1, next.sheetIdx)
        .map((l, offset) => ({ l, idx: prev.sheetIdx + 1 + offset }))
        .filter((x) => x.l.kind !== 'section');
      const pos = Math.max(0, gapLines.findIndex((x) => x.idx === i));
      const count = Math.max(1, gapLines.length);
      const spanStart = prev.win.endSec;
      const spanEnd = Math.max(spanStart + count * 0.5, next.win.startSec);
      const step = (spanEnd - spanStart) / count;
      lineSpans.set(i, {
        startSec: spanStart + pos * step,
        endSec: spanStart + (pos + 1) * step,
        matched: null,
      });
    } else if (!prev && next) {
      const leading = sheet.lines
        .slice(0, next.sheetIdx)
        .map((l, idx) => ({ l, idx }))
        .filter((x) => x.l.kind !== 'section');
      const pos = Math.max(0, leading.findIndex((x) => x.idx === i));
      const count = Math.max(1, leading.length);
      const spanEnd = Math.max(count * 0.5, next.win.startSec);
      const step = spanEnd / count;
      lineSpans.set(i, {
        startSec: pos * step,
        endSec: (pos + 1) * step,
        matched: null,
      });
    } else if (prev && !next) {
      const trailing = sheet.lines
        .slice(prev.sheetIdx + 1)
        .map((l, offset) => ({ l, idx: prev.sheetIdx + 1 + offset }))
        .filter((x) => x.l.kind !== 'section');
      const pos = Math.max(0, trailing.findIndex((x) => x.idx === i));
      const count = Math.max(1, trailing.length);
      const spanStart = prev.win.endSec;
      const spanEnd = Math.max(spanStart + count * 2, totalDur);
      const step = (spanEnd - spanStart) / count;
      lineSpans.set(i, {
        startSec: spanStart + pos * step,
        endSec: spanStart + (pos + 1) * step,
        matched: null,
      });
    }
  }

  interface ChordEvent {
    startSec: number;
    chord: string;
    target: AlignedChord;
  }

  const events: ChordEvent[] = [];
  const rows: ChordSheetRow[] = [];
  let pendingSection: string | null = null;
  let hasContent = false;

  for (let i = 0; i < sheet.lines.length; i++) {
    const line = sheet.lines[i]!;
    if (line.kind === 'section') {
      pendingSection = line.label;
      continue;
    }

    const span = lineSpans.get(i) ?? { startSec: 0, endSec: 2, matched: null };

    if (line.kind === 'chords') {
      const dur = Math.max(line.chords.length * MIN_SEGMENT_SEC, span.endSec - span.startSec);
      const step = dur / Math.max(1, line.chords.length);
      const chords: AlignedChord[] = line.chords.map((chord, ci) => {
        const startSec = span.startSec + ci * step;
        const aligned: AlignedChord = {
          segmentIndex: 0,
          chord,
          startSec,
          endSec: startSec + step,
        };
        events.push({ startSec, chord, target: aligned });
        return aligned;
      });
      rows.push({
        kind: 'instrumental',
        id: `ug-inst-${i}`,
        label: pendingSection ?? 'Chords',
        startSec: span.startSec,
        endSec: span.startSec + dur,
        chords,
        breakBefore: hasContent,
      });
      pendingSection = null;
      hasContent = true;
      continue;
    }

    if (pendingSection) {
      rows.push({
        kind: 'section',
        id: `ug-sec-${i}`,
        label: pendingSection,
        startSec: span.startSec,
        endSec: span.startSec,
        breakBefore: hasContent,
      });
      pendingSection = null;
    }

    const times = wordTimesForLine(
      line.words.map((w) => w.text),
      span.startSec,
      span.endSec,
      span.matched,
    );

    const words: AlignedWord[] = line.words.map((w, wi) => {
      const wt = times[wi] ?? { startSec: span.startSec, endSec: span.endSec };
      const wordSpan = Math.max(0.1, wt.endSec - wt.startSec);
      const chords: AlignedChord[] = w.chords.map((chord, ci) => {
        const cStart = wt.startSec + (ci / Math.max(1, w.chords.length)) * wordSpan;
        const aligned: AlignedChord = {
          segmentIndex: 0,
          chord,
          startSec: cStart,
          endSec: wt.endSec,
        };
        events.push({ startSec: cStart, chord, target: aligned });
        return aligned;
      });
      return {
        text: w.text,
        startSec: wt.startSec,
        endSec: wt.endSec,
        chords,
      };
    });

    rows.push({
      kind: 'lyric',
      id: `ug-line-${i}`,
      startSec: span.startSec,
      endSec: span.endSec,
      words,
      breakBefore: false,
    });
    hasContent = true;
  }

  events.sort((a, b) => a.startSec - b.startSec);

  const segments: ChordSegment[] = events.map((ev, idx) => {
    const next = events[idx + 1];
    const endSec = next
      ? Math.max(ev.startSec + MIN_SEGMENT_SEC, next.startSec)
      : Math.max(ev.startSec + 2, totalDur);
    ev.target.segmentIndex = idx;
    ev.target.endSec = endSec;
    return {
      startSec: ev.startSec,
      endSec,
      chord: ev.chord,
      confidence: 1,
    };
  });

  return { rows, segments, synced: true };
}
