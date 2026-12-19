import { endMs, hasKnownEnd, isGap, type LyricLine, type LyricWord } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import type { AlignedChord, AlignedWord, ChordSheetRow } from './chordLyricsAlign';
import type { ChordSegment, WebChordSheet } from './types';

const SKIP_UG_PENALTY = 0.18;
const SKIP_TIMED_PENALTY = 0.1;
const MATCH_11_THRESHOLD = 0.45;
const MATCH_MULTI_THRESHOLD = 0.52;
const MULTI_IMPROVEMENT_MARGIN = 0.06;
const WORD_LOOKAHEAD = 4;

export interface UgSyncedSheet {
  rows: ChordSheetRow[];
  segments: ChordSegment[];
  synced: boolean;
  versionMismatch: boolean;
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

interface MatchedAnchor {
  sheetIdx: number;
  startSec: number;
  endSec: number;
  words: LyricWord[] | null;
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

function splitTimedWindow(
  win: TimedLyricWindow,
  firstText: string,
  secondText: string,
): [{ startSec: number; endSec: number; words: LyricWord[] | null }, { startSec: number; endSec: number; words: LyricWord[] | null }] {
  const t1 = normalizeLyricText(firstText).split(' ').filter(Boolean).length;
  const t2 = normalizeLyricText(secondText).split(' ').filter(Boolean).length;
  const frac = Math.max(0.2, Math.min(0.8, t1 / Math.max(1, t1 + t2)));

  if (win.line.words.length >= 2) {
    const splitIdx = Math.max(1, Math.min(win.line.words.length - 1, Math.round(win.line.words.length * frac)));
    const firstWords = win.line.words.slice(0, splitIdx);
    const secondWords = win.line.words.slice(splitIdx);
    const midSec = Math.max(win.startSec, Math.min(win.endSec, secondWords[0]!.startMs / 1000));
    return [
      { startSec: win.startSec, endSec: midSec, words: firstWords },
      { startSec: midSec, endSec: win.endSec, words: secondWords },
    ];
  }

  const c1 = Math.max(1, firstText.length);
  const c2 = Math.max(1, secondText.length);
  const midSec = win.startSec + (win.endSec - win.startSec) * (c1 / (c1 + c2));
  return [
    { startSec: win.startSec, endSec: midSec, words: null },
    { startSec: midSec, endSec: win.endSec, words: null },
  ];
}

/**
 * Global monotonic DP alignment supporting 1-to-1, 2-to-1 (UG line split),
 * and 1-to-2 (UG line merge) matches across repeated song sections.
 */
function alignLyricLinesDp(
  ugLyrics: { sheetIdx: number; text: string }[],
  timedWindows: TimedLyricWindow[],
): MatchedAnchor[] {
  const n = ugLyrics.length;
  const m = timedWindows.length;
  const stride = m + 1;

  const sim11 = new Float64Array(n * m);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      sim11[i * m + j] = diceTokenSimilarity(ugLyrics[i]!.text, timedWindows[j]!.line.text);
    }
  }

  const dp = new Float64Array((n + 1) * stride);
  const back = new Uint8Array((n + 1) * stride);
  for (let i = 1; i <= n; i++) {
    dp[i * stride] = dp[(i - 1) * stride]! - SKIP_UG_PENALTY;
    back[i * stride] = 1;
  }
  for (let j = 1; j <= m; j++) {
    dp[j] = dp[j - 1]! - SKIP_TIMED_PENALTY;
    back[j] = 2;
  }

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let bestScore = dp[(i - 1) * stride + j]! - SKIP_UG_PENALTY;
      let bestOp = 1;

      const skipTimed = dp[i * stride + (j - 1)]! - SKIP_TIMED_PENALTY;
      if (skipTimed > bestScore) {
        bestScore = skipTimed;
        bestOp = 2;
      }

      const s11 = sim11[(i - 1) * m + (j - 1)]!;
      if (s11 >= MATCH_11_THRESHOLD) {
        const match11 = dp[(i - 1) * stride + (j - 1)]! + s11;
        if (match11 > bestScore) {
          bestScore = match11;
          bestOp = 3;
        }
      }

      if (i >= 2) {
        const combinedUg = `${ugLyrics[i - 2]!.text} ${ugLyrics[i - 1]!.text}`;
        const s21 = diceTokenSimilarity(combinedUg, timedWindows[j - 1]!.line.text);
        const maxSingle = Math.max(sim11[(i - 2) * m + (j - 1)]!, s11);
        if (s21 >= MATCH_MULTI_THRESHOLD && s21 > maxSingle + MULTI_IMPROVEMENT_MARGIN) {
          const match21 = dp[(i - 2) * stride + (j - 1)]! + s21 * 1.7;
          if (match21 > bestScore) {
            bestScore = match21;
            bestOp = 4;
          }
        }
      }

      if (j >= 2) {
        const combinedTimed = `${timedWindows[j - 2]!.line.text} ${timedWindows[j - 1]!.line.text}`;
        const s12 = diceTokenSimilarity(ugLyrics[i - 1]!.text, combinedTimed);
        const maxSingle = Math.max(sim11[(i - 1) * m + (j - 2)]!, s11);
        if (s12 >= MATCH_MULTI_THRESHOLD && s12 > maxSingle + MULTI_IMPROVEMENT_MARGIN) {
          const match12 = dp[(i - 1) * stride + (j - 2)]! + s12 * 1.5;
          if (match12 > bestScore) {
            bestScore = match12;
            bestOp = 5;
          }
        }
      }

      dp[i * stride + j] = bestScore;
      back[i * stride + j] = bestOp;
    }
  }

  const anchors: MatchedAnchor[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const op = back[i * stride + j]!;
    if (op === 3) {
      const win = timedWindows[j - 1]!;
      anchors.push({
        sheetIdx: ugLyrics[i - 1]!.sheetIdx,
        startSec: win.startSec,
        endSec: win.endSec,
        words: win.line.words.length > 0 ? win.line.words : null,
      });
      i -= 1;
      j -= 1;
    } else if (op === 4) {
      const win = timedWindows[j - 1]!;
      const [first, second] = splitTimedWindow(win, ugLyrics[i - 2]!.text, ugLyrics[i - 1]!.text);
      anchors.push({ sheetIdx: ugLyrics[i - 1]!.sheetIdx, ...second });
      anchors.push({ sheetIdx: ugLyrics[i - 2]!.sheetIdx, ...first });
      i -= 2;
      j -= 1;
    } else if (op === 5) {
      const w1 = timedWindows[j - 2]!;
      const w2 = timedWindows[j - 1]!;
      const mergedWords =
        w1.line.words.length > 0 || w2.line.words.length > 0
          ? [...w1.line.words, ...w2.line.words]
          : null;
      anchors.push({
        sheetIdx: ugLyrics[i - 1]!.sheetIdx,
        startSec: w1.startSec,
        endSec: w2.endSec,
        words: mergedWords,
      });
      i -= 1;
      j -= 2;
    } else if (op === 1 || j === 0) {
      i -= 1;
    } else {
      j -= 1;
    }
  }

  anchors.reverse();
  return anchors;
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

  return { rows, segments: [], synced: false, versionMismatch: false };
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
  matchedWords: LyricWord[] | null,
): { startSec: number; endSec: number }[] {
  const count = ugWords.length;
  if (count === 0) return [];

  if (matchedWords && matchedWords.length > 0) {
    const out: ({ startSec: number; endSec: number } | null)[] = new Array(count).fill(null);
    let cursor = 0;
    let matchedCount = 0;

    for (let wi = 0; wi < count; wi++) {
      const target = normalizeLyricText(ugWords[wi]!);
      if (!target) continue;
      const upper = Math.min(matchedWords.length - 1, cursor + WORD_LOOKAHEAD);
      let foundIdx = -1;
      for (let k = cursor; k <= upper; k++) {
        const cand = normalizeLyricText(matchedWords[k]!.text);
        if (cand && (cand === target || cand.includes(target) || target.includes(cand))) {
          foundIdx = k;
          break;
        }
      }
      if (foundIdx >= 0) {
        const sw = matchedWords[foundIdx]!;
        const s = Math.max(0, sw.startMs / 1000);
        const e = Math.max(s + 0.08, sw.endMs / 1000);
        out[wi] = { startSec: s, endSec: e };
        cursor = foundIdx + 1;
        matchedCount += 1;
      }
    }

    if (matchedCount > 0) {
      // Interpolate unmatched words cleanly between matched word anchors.
      let lastIdx = -1;
      for (let wi = 0; wi < count; wi++) {
        if (out[wi] !== null) {
          const gap = wi - lastIdx - 1;
          if (gap > 0) {
            const gStart = lastIdx >= 0 ? out[lastIdx]!.endSec : startSec;
            const gEnd = Math.max(gStart, out[wi]!.startSec);
            const step = (gEnd - gStart) / gap;
            for (let g = 0; g < gap; g++) {
              out[lastIdx + 1 + g] = { startSec: gStart + g * step, endSec: gStart + (g + 1) * step };
            }
          }
          lastIdx = wi;
        }
      }
      const trailing = count - 1 - lastIdx;
      if (trailing > 0) {
        const gStart = lastIdx >= 0 ? out[lastIdx]!.endSec : startSec;
        const gEnd = Math.max(gStart, endSec);
        const step = (gEnd - gStart) / trailing;
        for (let g = 0; g < trailing; g++) {
          out[lastIdx + 1 + g] = { startSec: gStart + g * step, endSec: gStart + (g + 1) * step };
        }
      }
      return out.map((item) => item ?? { startSec, endSec });
    }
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
 * Aligns an Ultimate Guitar chord sheet chronologically against synced lyrics using
 * global monotonic DP and flags version mismatches when lyrics do not correspond.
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

  const ugLyrics: { sheetIdx: number; text: string }[] = [];
  for (let i = 0; i < sheet.lines.length; i++) {
    const line = sheet.lines[i]!;
    if (line.kind === 'lyric') ugLyrics.push({ sheetIdx: i, text: line.text });
  }
  if (ugLyrics.length === 0) return buildStaticSheet(sheet);

  const matchedPositions = alignLyricLinesDp(ugLyrics, timedWindows);
  const enoughDataToJudge = timedWindows.length >= 4 && ugLyrics.length >= 4;
  const matchRatio = matchedPositions.length / ugLyrics.length;

  if (enoughDataToJudge && (matchedPositions.length < 2 || (ugLyrics.length >= 6 && matchRatio < 0.3))) {
    return { rows: [], segments: [], synced: false, versionMismatch: true };
  }
  if (matchedPositions.length < 2) {
    return buildStaticSheet(sheet);
  }

  const lastTimedEnd = timedWindows[timedWindows.length - 1]!.endSec;
  const totalDur = Math.max(durationSec ?? 0, lastTimedEnd);

  const lineSpans = new Map<number, { startSec: number; endSec: number; words: LyricWord[] | null }>();
  for (const anchor of matchedPositions) {
    lineSpans.set(anchor.sheetIdx, {
      startSec: anchor.startSec,
      endSec: anchor.endSec,
      words: anchor.words,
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
      const spanStart = prev.endSec;
      const spanEnd = Math.max(spanStart + count * 0.25, next.startSec);
      const step = (spanEnd - spanStart) / count;
      lineSpans.set(i, {
        startSec: spanStart + pos * step,
        endSec: spanStart + (pos + 1) * step,
        words: null,
      });
    } else if (!prev && next) {
      const leading = sheet.lines
        .slice(0, next.sheetIdx)
        .map((l, idx) => ({ l, idx }))
        .filter((x) => x.l.kind !== 'section');
      const pos = Math.max(0, leading.findIndex((x) => x.idx === i));
      const count = Math.max(1, leading.length);
      const spanEnd = Math.max(count * 0.25, next.startSec);
      const step = spanEnd / count;
      lineSpans.set(i, {
        startSec: pos * step,
        endSec: (pos + 1) * step,
        words: null,
      });
    } else if (prev && !next) {
      const trailing = sheet.lines
        .slice(prev.sheetIdx + 1)
        .map((l, offset) => ({ l, idx: prev.sheetIdx + 1 + offset }))
        .filter((x) => x.l.kind !== 'section');
      const pos = Math.max(0, trailing.findIndex((x) => x.idx === i));
      const count = Math.max(1, trailing.length);
      const spanStart = prev.endSec;
      const spanEnd = Math.max(spanStart + count * 2, totalDur);
      const step = (spanEnd - spanStart) / count;
      lineSpans.set(i, {
        startSec: spanStart + pos * step,
        endSec: spanStart + (pos + 1) * step,
        words: null,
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

    const span = lineSpans.get(i) ?? { startSec: 0, endSec: 2, words: null };

    if (line.kind === 'chords') {
      const dur = Math.max(0.25, span.endSec - span.startSec);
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
      span.words,
    );

    const words: AlignedWord[] = line.words.map((w, wi) => {
      const wt = times[wi] ?? { startSec: span.startSec, endSec: span.endSec };
      const wordSpan = Math.max(0.08, wt.endSec - wt.startSec);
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

  // Enforce non-decreasing, strictly non-overlapping chord boundaries.
  let prevStart = 0;
  const starts = events.map((ev) => {
    const clamped = Math.max(prevStart, Number.isFinite(ev.startSec) ? ev.startSec : prevStart);
    prevStart = clamped;
    return clamped;
  });

  const segments: ChordSegment[] = events.map((ev, idx) => {
    const startSec = starts[idx]!;
    const endSec =
      idx + 1 < starts.length
        ? Math.max(startSec, starts[idx + 1]!)
        : Math.max(startSec + 2, totalDur);
    ev.target.segmentIndex = idx;
    ev.target.startSec = startSec;
    ev.target.endSec = endSec;
    return {
      startSec,
      endSec,
      chord: ev.chord,
      confidence: 1,
    };
  });

  return { rows, segments, synced: true, versionMismatch: false };
}
