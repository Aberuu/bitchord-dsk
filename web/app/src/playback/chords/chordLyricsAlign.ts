import { endMs, hasKnownEnd, isGap } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import type { ChordSegment } from './types';

export interface AlignedChord {
  segmentIndex: number;
  chord: string;
  startSec: number;
  endSec: number;
  carried?: boolean;
}

export interface AlignedWord {
  text: string;
  startSec: number;
  endSec: number;
  chords: AlignedChord[];
}

export type ChordSheetRow =
  | {
      kind: 'section';
      id: string;
      label: string;
      startSec: number;
      endSec: number;
      breakBefore: boolean;
    }
  | {
      kind: 'instrumental';
      id: string;
      label: string;
      startSec: number;
      endSec: number;
      chords: AlignedChord[];
      breakBefore: boolean;
    }
  | {
      kind: 'lyric';
      id: string;
      startSec: number;
      endSec: number;
      words: AlignedWord[];
      breakBefore: boolean;
    };

const LINE_LEAD_TOLERANCE_SEC = 0.35;
const LINE_TAIL_EPSILON_SEC = 0.05;
const INTRO_MIN_SEC = 3.0;
const INSTRUMENTAL_GAP_SEC = 4.0;
const STANZA_BREAK_SEC = 1.8;
const OUTRO_MIN_SEC = 3.0;

function dedupConsecutiveChords(chords: AlignedChord[]): AlignedChord[] {
  const out: AlignedChord[] = [];
  for (const c of chords) {
    const prev = out[out.length - 1];
    if (prev && prev.chord === c.chord) continue;
    out.push(c);
  }
  return out;
}

function estimateWordsForLine(text: string, startSec: number, endSec: number): AlignedWord[] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalChars = tokens.reduce((sum, tok) => sum + tok.length, 0) + Math.max(0, tokens.length - 1);
  const span = Math.max(0.2, endSec - startSec);
  let cursor = 0;
  return tokens.map((tok, idx) => {
    const fracStart = cursor / Math.max(1, totalChars);
    cursor += tok.length + (idx < tokens.length - 1 ? 1 : 0);
    const fracEnd = cursor / Math.max(1, totalChars);
    return {
      text: tok,
      startSec: startSec + fracStart * span,
      endSec: startSec + fracEnd * span,
      chords: [],
    };
  });
}

function findTargetWordIndex(words: AlignedWord[], timeSec: number): number {
  if (words.length <= 1) return 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (timeSec >= w.startSec && timeSec < w.endSec) return i;
  }
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < words.length; i++) {
    const dist = Math.abs(words[i]!.startSec - timeSec);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function alignUnsyncedLyrics(
  playable: AlignedChord[],
  lyrics: LyricsResult,
  totalDur: number,
): ChordSheetRow[] {
  const textLines = lyrics.lines.map((l) => l.text.trim()).filter(Boolean);
  if (textLines.length === 0) return [];
  const span = Math.max(totalDur, playable[playable.length - 1]?.endSec ?? 1);
  const lineDur = span / textLines.length;
  const rows: ChordSheetRow[] = [];
  const used = new Set<number>();

  textLines.forEach((text, i) => {
    const startSec = i * lineDur;
    const endSec = startSec + lineDur;
    const words = estimateWordsForLine(text, startSec, endSec);
    if (words.length === 0) return;

    for (const c of playable) {
      if (used.has(c.segmentIndex)) continue;
      if (c.startSec >= startSec - 0.01 && c.startSec < endSec) {
        used.add(c.segmentIndex);
        const wi = findTargetWordIndex(words, c.startSec);
        const target = words[wi]!;
        if (target.chords[target.chords.length - 1]?.chord !== c.chord) {
          target.chords.push(c);
        }
      }
    }

    rows.push({
      kind: 'lyric',
      id: `unsynced-${i}`,
      startSec,
      endSec,
      words,
      breakBefore: false,
    });
  });

  return rows;
}

/**
 * Aligns audio-derived chord segments onto lyric words (word-synced or
 * interpolated line-synced) and inserts instrumental section headers.
 */
export function alignChordsToLyrics(
  segments: ChordSegment[],
  lyrics: LyricsResult | null,
  durationSec?: number,
): ChordSheetRow[] {
  if (!lyrics || lyrics.lines.length === 0 || segments.length === 0) return [];

  const playable: AlignedChord[] = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    if (s.chord === 'N.C.') continue;
    playable.push({
      segmentIndex: i,
      chord: s.chord,
      startSec: s.startSec,
      endSec: s.endSec,
    });
  }
  if (playable.length === 0) return [];

  const totalDur = Math.max(durationSec ?? 0, segments[segments.length - 1]!.endSec);

  if (!lyrics.synced) {
    return alignUnsyncedLyrics(playable, lyrics, totalDur);
  }

  const sung = lyrics.lines
    .filter((l) => !isGap(l) && l.text.trim().length > 0)
    .sort((a, b) => a.timeMs - b.timeMs);

  if (sung.length === 0) return [];

  const windows = sung.map((l, i) => {
    const startSec = Math.max(0, l.timeMs / 1000);
    const knownEnd = hasKnownEnd(l) ? endMs(l) / 1000 : null;
    const nextStart = sung[i + 1] ? Math.max(startSec, sung[i + 1]!.timeMs / 1000) : null;
    let endSec: number;
    if (knownEnd !== null && knownEnd > startSec) {
      endSec = nextStart !== null ? Math.min(knownEnd, nextStart) : knownEnd;
    } else if (nextStart !== null) {
      endSec = Math.max(startSec + 0.4, nextStart);
    } else {
      endSec = Math.max(startSec + 4, totalDur);
    }
    return { line: l, startSec, endSec };
  });

  const rows: ChordSheetRow[] = [];
  const used = new Set<number>();

  // Intro section when vocals enter after a noticeable instrumental opening.
  const firstStart = windows[0]!.startSec;
  if (firstStart >= INTRO_MIN_SEC) {
    const introCandidates = playable.filter((c) => c.startSec < firstStart - LINE_LEAD_TOLERANCE_SEC);
    const introChords = dedupConsecutiveChords(introCandidates);
    if (introChords.length > 0) {
      for (const c of introCandidates) used.add(c.segmentIndex);
      rows.push({
        kind: 'instrumental',
        id: 'intro',
        label: 'Intro',
        startSec: introChords[0]!.startSec,
        endSec: firstStart,
        chords: introChords,
        breakBefore: false,
      });
    }
  }

  for (let i = 0; i < windows.length; i++) {
    const current = windows[i]!;
    const prevEnd = i > 0 ? windows[i - 1]!.endSec : 0;
    const gapDur = i > 0 ? current.startSec - prevEnd : 0;
    let addedInstrumental = false;

    if (i > 0 && gapDur >= INSTRUMENTAL_GAP_SEC) {
      const gapCandidates = playable.filter(
        (c) =>
          !used.has(c.segmentIndex) &&
          c.startSec >= prevEnd &&
          c.startSec < current.startSec - LINE_LEAD_TOLERANCE_SEC,
      );
      const gapChords = dedupConsecutiveChords(gapCandidates);
      if (gapChords.length > 0) {
        for (const c of gapCandidates) used.add(c.segmentIndex);
        rows.push({
          kind: 'instrumental',
          id: `inst-${i}`,
          label: 'Instrumental',
          startSec: prevEnd,
          endSec: current.startSec,
          chords: gapChords,
          breakBefore: true,
        });
        addedInstrumental = true;
      }
    }

    const breakBefore = i > 0 && (addedInstrumental || gapDur >= STANZA_BREAK_SEC);

    const words: AlignedWord[] =
      current.line.words.length > 0
        ? current.line.words.map((w) => ({
            text: w.text,
            startSec: w.startMs / 1000,
            endSec: Math.max(w.startMs, w.endMs) / 1000,
            chords: [],
          }))
        : estimateWordsForLine(current.line.text, current.startSec, current.endSec);

    if (words.length === 0) continue;

    let placedCount = 0;
    for (const c of playable) {
      if (used.has(c.segmentIndex)) continue;
      if (
        c.startSec >= current.startSec - LINE_LEAD_TOLERANCE_SEC &&
        c.startSec < current.endSec - LINE_TAIL_EPSILON_SEC
      ) {
        used.add(c.segmentIndex);
        const wi = findTargetWordIndex(words, c.startSec);
        const target = words[wi]!;
        if (target.chords[target.chords.length - 1]?.chord !== c.chord) {
          target.chords.push(c);
          placedCount += 1;
        }
      }
    }

    // Carry the active chord onto the first word of a stanza or any chordless line.
    if (words[0]!.chords.length === 0 && (i === 0 || breakBefore || placedCount === 0)) {
      const held = playable.find(
        (c) => c.startSec <= current.startSec && c.endSec > current.startSec,
      );
      if (held) {
        words[0]!.chords.push({ ...held, carried: true });
      }
    }

    rows.push({
      kind: 'lyric',
      id: `line-${i}`,
      startSec: current.startSec,
      endSec: current.endSec,
      words,
      breakBefore,
    });
  }

  // Outro section when chords continue significantly past the last lyric line.
  const lastEnd = windows[windows.length - 1]!.endSec;
  if (totalDur - lastEnd >= OUTRO_MIN_SEC) {
    const outroCandidates = playable.filter(
      (c) => (!used.has(c.segmentIndex) && c.startSec >= lastEnd - 0.25) || c.endSec > lastEnd + 0.5,
    );
    const outroChords = dedupConsecutiveChords(outroCandidates);
    if (outroChords.length > 0) {
      rows.push({
        kind: 'instrumental',
        id: 'outro',
        label: 'Outro',
        startSec: lastEnd,
        endSec: totalDur,
        chords: outroChords,
        breakBefore: true,
      });
    }
  }

  return rows;
}

/** Returns the index of the sheet row currently active at [sec]. */
export function activeRowIndex(
  rows: ChordSheetRow[],
  sec: number,
  activeSegmentIdx: number,
): number {
  if (rows.length === 0) return -1;
  const time = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind === 'section') continue;
    if (time >= row.startSec && time < row.endSec) return i;
  }
  if (activeSegmentIdx >= 0) {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.kind === 'section') continue;
      if (row.kind === 'instrumental') {
        if (row.chords.some((c) => c.segmentIndex === activeSegmentIdx)) return i;
      } else if (row.words.some((w) => w.chords.some((c) => c.segmentIndex === activeSegmentIdx))) {
        return i;
      }
    }
  }
  // Fall back to monotonic upper-bound so gaps never jump to the end of the sheet.
  let firstContent = -1;
  let lastStarted = -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind === 'section') continue;
    if (firstContent < 0) firstContent = i;
    if (row.startSec <= time) lastStarted = i;
  }
  if (firstContent < 0) return -1;
  return lastStarted >= 0 ? lastStarted : firstContent;
}
