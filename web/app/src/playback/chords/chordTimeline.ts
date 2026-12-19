import { parseChordName, formatChord, shouldPreferFlats } from './guitarVoicings';
import type { ChordSegment } from './types';

const SILENCE_RMS_THRESHOLD = 0.008;
const MIN_SEGMENT_SEC = 0.65;
const SMOOTH_RADIUS_FRAMES = 3;

export interface BuildTimelineInput {
  rawChords: string[];
  strengths: number[];
  rmsFrames?: number[];
  hopSec: number;
  durationSec: number;
  key: string;
  scale: 'major' | 'minor';
}

function normalizeLabel(raw: string, preferFlats: boolean): string {
  const parsed = parseChordName(raw);
  if (!parsed) return 'N.C.';
  return formatChord(parsed.rootPc, parsed.minor, preferFlats);
}

/**
 * Smooths raw frame-level chord predictions into a stable, seekable timeline
 * with RMS silence gating and micro-segment absorption.
 */
export function buildChordTimeline({
  rawChords,
  strengths,
  rmsFrames,
  hopSec,
  durationSec,
  key,
  scale,
}: BuildTimelineInput): ChordSegment[] {
  const count = rawChords.length;
  if (count === 0 || hopSec <= 0) return [];

  const preferFlats = shouldPreferFlats(key, scale);
  const normalized: string[] = new Array(count);
  const safeStrength: number[] = new Array(count);

  for (let i = 0; i < count; i++) {
    const rms = rmsFrames?.[i];
    if (rms !== undefined && rms < SILENCE_RMS_THRESHOLD) {
      normalized[i] = 'N.C.';
      safeStrength[i] = 0;
    } else {
      normalized[i] = normalizeLabel(rawChords[i] ?? '', preferFlats);
      safeStrength[i] = Number.isFinite(strengths[i]) ? Math.max(0, Math.min(1, strengths[i]!)) : 0.5;
    }
  }

  // Sliding-window weighted mode filter to eliminate single-frame flicker.
  const smoothed: string[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const start = Math.max(0, i - SMOOTH_RADIUS_FRAMES);
    const end = Math.min(count - 1, i + SMOOTH_RADIUS_FRAMES);
    const weights = new Map<string, number>();
    for (let j = start; j <= end; j++) {
      const label = normalized[j]!;
      const w = label === 'N.C.' ? 0.85 : Math.max(0.25, safeStrength[j]!);
      weights.set(label, (weights.get(label) ?? 0) + w);
    }
    let bestLabel = normalized[i]!;
    let bestWeight = -1;
    for (const [label, w] of weights) {
      if (w > bestWeight) {
        bestWeight = w;
        bestLabel = label;
      }
    }
    smoothed[i] = bestLabel;
  }

  // Merge consecutive identical frames into initial segments.
  let segments: ChordSegment[] = [];
  const totalDur = durationSec > 0 ? durationSec : count * hopSec;
  let segStart = 0;
  let currentLabel = smoothed[0]!;
  let strengthSum = safeStrength[0]!;
  let strengthCount = 1;

  for (let i = 1; i < count; i++) {
    const label = smoothed[i]!;
    if (label === currentLabel) {
      strengthSum += safeStrength[i]!;
      strengthCount += 1;
      continue;
    }
    const endSec = Math.min(totalDur, i * hopSec);
    if (endSec > segStart) {
      segments.push({
        startSec: segStart,
        endSec,
        chord: currentLabel,
        confidence: strengthSum / strengthCount,
      });
    }
    segStart = endSec;
    currentLabel = label;
    strengthSum = safeStrength[i]!;
    strengthCount = 1;
  }
  if (totalDur > segStart) {
    segments.push({
      startSec: segStart,
      endSec: totalDur,
      chord: currentLabel,
      confidence: strengthSum / strengthCount,
    });
  }

  // Absorb micro-segments shorter than MIN_SEGMENT_SEC into the stronger adjacent neighbor.
  if (segments.length > 1) {
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const dur = seg.endSec - seg.startSec;
      if (dur >= MIN_SEGMENT_SEC) continue;
      if (seg.chord === 'N.C.' && (i === 0 || i === segments.length - 1)) continue;
      const prev = i > 0 ? segments[i - 1]! : null;
      const next = i < segments.length - 1 ? segments[i + 1]! : null;
      if (!prev && !next) continue;
      if (prev && next) {
        seg.chord = prev.confidence >= next.confidence ? prev.chord : next.chord;
      } else {
        seg.chord = (prev ?? next)!.chord;
      }
    }
    const merged: ChordSegment[] = [];
    for (const seg of segments) {
      const last = merged[merged.length - 1];
      if (last && last.chord === seg.chord) {
        const lastDur = last.endSec - last.startSec;
        const segDur = seg.endSec - seg.startSec;
        const total = Math.max(0.001, lastDur + segDur);
        last.confidence = (last.confidence * lastDur + seg.confidence * segDur) / total;
        last.endSec = seg.endSec;
      } else {
        merged.push({ ...seg });
      }
    }
    segments = merged;
  }

  return segments;
}

/** Finds the active segment at [sec] via binary search and returns the next 2 distinct chords. */
export function chordAtTime(
  segments: ChordSegment[],
  sec: number,
): { index: number; segment: ChordSegment | null; next: ChordSegment[]; progress: number } {
  if (segments.length === 0) {
    return { index: -1, segment: null, next: [], progress: 0 };
  }
  const time = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  let lo = 0;
  let hi = segments.length - 1;
  let idx = segments.length - 1;
  if (time < segments[0]!.startSec) {
    idx = 0;
  } else {
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = segments[mid]!;
      if (time < seg.startSec) {
        hi = mid - 1;
      } else if (time >= seg.endSec) {
        lo = mid + 1;
      } else {
        idx = mid;
        break;
      }
    }
  }
  const segment = segments[idx]!;
  const span = Math.max(0.001, segment.endSec - segment.startSec);
  const progress = Math.max(0, Math.min(1, (time - segment.startSec) / span));

  const next: ChordSegment[] = [];
  let prevChord = segment.chord;
  for (let i = idx + 1; i < segments.length && next.length < 2; i++) {
    const candidate = segments[i]!;
    if (candidate.chord === 'N.C.' || candidate.chord === prevChord) continue;
    next.push(candidate);
    prevChord = candidate.chord;
  }

  return { index: idx, segment, next, progress };
}
