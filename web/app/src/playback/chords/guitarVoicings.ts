import type { ChordSegment } from './types';

export const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
export const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

const PITCH_CLASS_MAP: Record<string, number> = {
  C: 0,
  'B#': 0,
  'C#': 1,
  Db: 1,
  D: 2,
  'D#': 3,
  Eb: 3,
  E: 4,
  Fb: 4,
  F: 5,
  'E#': 5,
  'F#': 6,
  Gb: 6,
  G: 7,
  'G#': 8,
  Ab: 8,
  A: 9,
  'A#': 10,
  Bb: 10,
  B: 11,
  Cb: 11,
};

const FLAT_MAJOR_KEYS = new Set(['F', 'Bb', 'Eb', 'Ab', 'Db']);
const FLAT_MINOR_KEYS = new Set(['D', 'G', 'C', 'F', 'Bb', 'Eb']);

const EASY_OPEN_CHORDS = new Set(['C', 'G', 'D', 'A', 'E', 'Am', 'Em', 'Dm']);

export interface GuitarVoicing {
  label: string;
  /** Frets for strings [E, A, D, G, B, e]: -1 = muted, 0 = open, >= 1 = absolute fret. */
  frets: [number, number, number, number, number, number];
  /** Finger numbers [E, A, D, G, B, e]: 0 = none/open/muted, 1..4 = index..pinky. */
  fingers: [number, number, number, number, number, number];
  baseFret: number;
  barre?: { fret: number; fromString: number; toString: number };
}

export function normalizePitchName(raw: string, preferFlats = false): string | null {
  const pc = PITCH_CLASS_MAP[raw.trim()];
  if (pc === undefined) return null;
  return preferFlats ? FLAT_NAMES[pc]! : SHARP_NAMES[pc]!;
}

export function parseChordName(chord: string): { rootPc: number; minor: boolean } | null {
  const trimmed = chord.trim();
  if (!trimmed || trimmed === 'N.C.' || trimmed === 'N') return null;
  const match = /^([A-G][#b]?)(m)?(?:maj|min|dim|aug|sus|add|\d|\/.*)*$/.exec(trimmed);
  if (!match) return null;
  const rootPc = PITCH_CLASS_MAP[match[1]!];
  if (rootPc === undefined) return null;
  const minor = match[2] === 'm' && !trimmed.startsWith(`${match[1]}maj`);
  return { rootPc, minor };
}

export function shouldPreferFlats(key: string, scale: 'major' | 'minor'): boolean {
  const normalized = key.trim();
  return scale === 'minor' ? FLAT_MINOR_KEYS.has(normalized) : FLAT_MAJOR_KEYS.has(normalized);
}

export function formatChord(rootPc: number, minor: boolean, preferFlats = false): string {
  const idx = ((rootPc % 12) + 12) % 12;
  const root = preferFlats ? FLAT_NAMES[idx]! : SHARP_NAMES[idx]!;
  return minor ? `${root}m` : root;
}

export function transposeChord(chord: string, semitones: number, preferFlats = false): string {
  const parsed = parseChordName(chord);
  if (!parsed) return 'N.C.';
  return formatChord(parsed.rootPc + semitones, parsed.minor, preferFlats);
}

export function transposeKey(
  key: string,
  scale: 'major' | 'minor',
  semitones: number,
): { key: string; scale: 'major' | 'minor'; preferFlats: boolean } {
  const rootPc = PITCH_CLASS_MAP[key.trim()];
  if (rootPc === undefined) {
    return { key, scale, preferFlats: shouldPreferFlats(key, scale) };
  }
  const shifted = ((rootPc + semitones) % 12 + 12) % 12;
  const sharpKey = SHARP_NAMES[shifted]!;
  const flatKey = FLAT_NAMES[shifted]!;
  const useFlats = shouldPreferFlats(flatKey, scale);
  return {
    key: useFlats ? flatKey : sharpKey,
    scale,
    preferFlats: useFlats,
  };
}

/** Standard major and minor guitar voicings keyed by canonical sharp chord name. */
const VOICINGS: Record<string, GuitarVoicing[]> = {
  C: [
    { label: 'Open', frets: [-1, 3, 2, 0, 1, 0], fingers: [0, 3, 2, 0, 1, 0], baseFret: 1 },
    { label: 'Barre 3fr', frets: [-1, 3, 5, 5, 5, 3], fingers: [0, 1, 2, 3, 4, 1], baseFret: 3, barre: { fret: 3, fromString: 1, toString: 5 } },
  ],
  'C#': [
    { label: 'Barre 4fr', frets: [-1, 4, 6, 6, 6, 4], fingers: [0, 1, 2, 3, 4, 1], baseFret: 4, barre: { fret: 4, fromString: 1, toString: 5 } },
    { label: 'Barre 9fr', frets: [9, 11, 11, 10, 9, 9], fingers: [1, 3, 4, 2, 1, 1], baseFret: 9, barre: { fret: 9, fromString: 0, toString: 5 } },
  ],
  D: [
    { label: 'Open', frets: [-1, -1, 0, 2, 3, 2], fingers: [0, 0, 0, 1, 3, 2], baseFret: 1 },
    { label: 'Barre 5fr', frets: [-1, 5, 7, 7, 7, 5], fingers: [0, 1, 2, 3, 4, 1], baseFret: 5, barre: { fret: 5, fromString: 1, toString: 5 } },
  ],
  'D#': [
    { label: 'Barre 6fr', frets: [-1, 6, 8, 8, 8, 6], fingers: [0, 1, 2, 3, 4, 1], baseFret: 6, barre: { fret: 6, fromString: 1, toString: 5 } },
    { label: 'Triad', frets: [-1, -1, 1, 3, 4, 3], fingers: [0, 0, 1, 2, 4, 3], baseFret: 1 },
  ],
  E: [
    { label: 'Open', frets: [0, 2, 2, 1, 0, 0], fingers: [0, 2, 3, 1, 0, 0], baseFret: 1 },
    { label: 'Barre 7fr', frets: [-1, 7, 9, 9, 9, 7], fingers: [0, 1, 2, 3, 4, 1], baseFret: 7, barre: { fret: 7, fromString: 1, toString: 5 } },
  ],
  F: [
    { label: 'Barre 1fr', frets: [1, 3, 3, 2, 1, 1], fingers: [1, 3, 4, 2, 1, 1], baseFret: 1, barre: { fret: 1, fromString: 0, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 3, 2, 1, 1], fingers: [0, 0, 3, 2, 1, 1], baseFret: 1, barre: { fret: 1, fromString: 4, toString: 5 } },
  ],
  'F#': [
    { label: 'Barre 2fr', frets: [2, 4, 4, 3, 2, 2], fingers: [1, 3, 4, 2, 1, 1], baseFret: 2, barre: { fret: 2, fromString: 0, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 4, 3, 2, 2], fingers: [0, 0, 3, 2, 1, 1], baseFret: 1, barre: { fret: 2, fromString: 4, toString: 5 } },
  ],
  G: [
    { label: 'Open', frets: [3, 2, 0, 0, 0, 3], fingers: [2, 1, 0, 0, 0, 3], baseFret: 1 },
    { label: 'Barre 3fr', frets: [3, 5, 5, 4, 3, 3], fingers: [1, 3, 4, 2, 1, 1], baseFret: 3, barre: { fret: 3, fromString: 0, toString: 5 } },
  ],
  'G#': [
    { label: 'Barre 4fr', frets: [4, 6, 6, 5, 4, 4], fingers: [1, 3, 4, 2, 1, 1], baseFret: 4, barre: { fret: 4, fromString: 0, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 6, 5, 4, 4], fingers: [0, 0, 3, 2, 1, 1], baseFret: 3, barre: { fret: 4, fromString: 4, toString: 5 } },
  ],
  A: [
    { label: 'Open', frets: [-1, 0, 2, 2, 2, 0], fingers: [0, 0, 1, 2, 3, 0], baseFret: 1 },
    { label: 'Barre 5fr', frets: [5, 7, 7, 6, 5, 5], fingers: [1, 3, 4, 2, 1, 1], baseFret: 5, barre: { fret: 5, fromString: 0, toString: 5 } },
  ],
  'A#': [
    { label: 'Barre 1fr', frets: [-1, 1, 3, 3, 3, 1], fingers: [0, 1, 2, 3, 4, 1], baseFret: 1, barre: { fret: 1, fromString: 1, toString: 5 } },
    { label: 'Barre 6fr', frets: [6, 8, 8, 7, 6, 6], fingers: [1, 3, 4, 2, 1, 1], baseFret: 6, barre: { fret: 6, fromString: 0, toString: 5 } },
  ],
  B: [
    { label: 'Barre 2fr', frets: [-1, 2, 4, 4, 4, 2], fingers: [0, 1, 2, 3, 4, 1], baseFret: 2, barre: { fret: 2, fromString: 1, toString: 5 } },
    { label: 'Barre 7fr', frets: [7, 9, 9, 8, 7, 7], fingers: [1, 3, 4, 2, 1, 1], baseFret: 7, barre: { fret: 7, fromString: 0, toString: 5 } },
  ],
  Cm: [
    { label: 'Barre 3fr', frets: [-1, 3, 5, 5, 4, 3], fingers: [0, 1, 3, 4, 2, 1], baseFret: 3, barre: { fret: 3, fromString: 1, toString: 5 } },
    { label: 'Barre 8fr', frets: [8, 10, 10, 8, 8, 8], fingers: [1, 3, 4, 1, 1, 1], baseFret: 8, barre: { fret: 8, fromString: 0, toString: 5 } },
  ],
  'C#m': [
    { label: 'Barre 4fr', frets: [-1, 4, 6, 6, 5, 4], fingers: [0, 1, 3, 4, 2, 1], baseFret: 4, barre: { fret: 4, fromString: 1, toString: 5 } },
    { label: 'Open alt', frets: [-1, 4, 2, 1, 2, 0], fingers: [0, 4, 2, 1, 3, 0], baseFret: 1 },
  ],
  Dm: [
    { label: 'Open', frets: [-1, -1, 0, 2, 3, 1], fingers: [0, 0, 0, 2, 3, 1], baseFret: 1 },
    { label: 'Barre 5fr', frets: [-1, 5, 7, 7, 6, 5], fingers: [0, 1, 3, 4, 2, 1], baseFret: 5, barre: { fret: 5, fromString: 1, toString: 5 } },
  ],
  'D#m': [
    { label: 'Barre 6fr', frets: [-1, 6, 8, 8, 7, 6], fingers: [0, 1, 3, 4, 2, 1], baseFret: 6, barre: { fret: 6, fromString: 1, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 1, 3, 4, 2], fingers: [0, 0, 1, 3, 4, 2], baseFret: 1 },
  ],
  Em: [
    { label: 'Open', frets: [0, 2, 2, 0, 0, 0], fingers: [0, 2, 3, 0, 0, 0], baseFret: 1 },
    { label: 'Barre 7fr', frets: [-1, 7, 9, 9, 8, 7], fingers: [0, 1, 3, 4, 2, 1], baseFret: 7, barre: { fret: 7, fromString: 1, toString: 5 } },
  ],
  Fm: [
    { label: 'Barre 1fr', frets: [1, 3, 3, 1, 1, 1], fingers: [1, 3, 4, 1, 1, 1], baseFret: 1, barre: { fret: 1, fromString: 0, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 3, 1, 1, 1], fingers: [0, 0, 3, 1, 1, 1], baseFret: 1, barre: { fret: 1, fromString: 3, toString: 5 } },
  ],
  'F#m': [
    { label: 'Barre 2fr', frets: [2, 4, 4, 2, 2, 2], fingers: [1, 3, 4, 1, 1, 1], baseFret: 2, barre: { fret: 2, fromString: 0, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 4, 2, 2, 2], fingers: [0, 0, 3, 1, 1, 1], baseFret: 1, barre: { fret: 2, fromString: 3, toString: 5 } },
  ],
  Gm: [
    { label: 'Barre 3fr', frets: [3, 5, 5, 3, 3, 3], fingers: [1, 3, 4, 1, 1, 1], baseFret: 3, barre: { fret: 3, fromString: 0, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 5, 3, 3, 3], fingers: [0, 0, 3, 1, 1, 1], baseFret: 2, barre: { fret: 3, fromString: 3, toString: 5 } },
  ],
  'G#m': [
    { label: 'Barre 4fr', frets: [4, 6, 6, 4, 4, 4], fingers: [1, 3, 4, 1, 1, 1], baseFret: 4, barre: { fret: 4, fromString: 0, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 6, 4, 4, 4], fingers: [0, 0, 3, 1, 1, 1], baseFret: 3, barre: { fret: 4, fromString: 3, toString: 5 } },
  ],
  Am: [
    { label: 'Open', frets: [-1, 0, 2, 2, 1, 0], fingers: [0, 0, 2, 3, 1, 0], baseFret: 1 },
    { label: 'Barre 5fr', frets: [5, 7, 7, 5, 5, 5], fingers: [1, 3, 4, 1, 1, 1], baseFret: 5, barre: { fret: 5, fromString: 0, toString: 5 } },
  ],
  'A#m': [
    { label: 'Barre 1fr', frets: [-1, 1, 3, 3, 2, 1], fingers: [0, 1, 3, 4, 2, 1], baseFret: 1, barre: { fret: 1, fromString: 1, toString: 5 } },
    { label: 'Barre 6fr', frets: [6, 8, 8, 6, 6, 6], fingers: [1, 3, 4, 1, 1, 1], baseFret: 6, barre: { fret: 6, fromString: 0, toString: 5 } },
  ],
  Bm: [
    { label: 'Barre 2fr', frets: [-1, 2, 4, 4, 3, 2], fingers: [0, 1, 3, 4, 2, 1], baseFret: 2, barre: { fret: 2, fromString: 1, toString: 5 } },
    { label: 'Mini', frets: [-1, -1, 4, 4, 3, 2], fingers: [0, 0, 3, 4, 2, 1], baseFret: 1 },
  ],
};

export function getVoicingsForChord(chord: string): GuitarVoicing[] {
  const parsed = parseChordName(chord);
  if (!parsed) return [];
  const canonical = formatChord(parsed.rootPc, parsed.minor, false);
  return VOICINGS[canonical] ?? [];
}

export function suggestCapo(
  segments: ChordSegment[],
  transpose = 0,
): { capo: number; easyPercent: number; baseEasyPercent: number } | null {
  let totalDur = 0;
  const playable: { chord: string; dur: number }[] = [];
  for (const seg of segments) {
    const parsed = parseChordName(seg.chord);
    if (!parsed) continue;
    const dur = Math.max(0.1, seg.endSec - seg.startSec);
    totalDur += dur;
    playable.push({ chord: seg.chord, dur });
  }
  if (totalDur <= 0 || playable.length === 0) return null;

  const scoreForCapo = (capo: number) => {
    const shift = transpose - capo;
    let easyDur = 0;
    for (const item of playable) {
      const shape = transposeChord(item.chord, shift, false);
      if (EASY_OPEN_CHORDS.has(shape)) easyDur += item.dur;
    }
    return Math.round((easyDur / totalDur) * 100);
  };

  const baseEasyPercent = scoreForCapo(0);
  let bestCapo = 0;
  let bestPercent = baseEasyPercent;
  for (let capo = 1; capo <= 7; capo++) {
    const pct = scoreForCapo(capo);
    if (pct > bestPercent) {
      bestPercent = pct;
      bestCapo = capo;
    }
  }
  if (bestCapo === 0 || bestPercent - baseEasyPercent < 20) return null;
  return { capo: bestCapo, easyPercent: bestPercent, baseEasyPercent };
}
