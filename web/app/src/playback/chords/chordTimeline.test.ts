import { describe, expect, it } from 'vitest';
import { buildChordTimeline, chordAtTime } from './chordTimeline';
import {
  FLAT_NAMES,
  getVoicingsForChord,
  parseChordName,
  SHARP_NAMES,
  suggestCapo,
  transposeChord,
  transposeKey,
} from './guitarVoicings';

describe('guitarVoicings', () => {
  it('parses and transposes sharp, flat, minor, slash, extended, and N.C. chords across -6..+6 semitones', () => {
    expect(parseChordName('N.C.')).toBeNull();
    expect(parseChordName('F#m')).toEqual({ rootPc: 6, minor: true, suffix: 'm', bassPc: null });
    expect(parseChordName('Bb')).toEqual({ rootPc: 10, minor: false, suffix: '', bassPc: null });
    expect(parseChordName('D/F#')).toEqual({ rootPc: 2, minor: false, suffix: '', bassPc: 6 });
    expect(parseChordName('Cadd9')).toEqual({ rootPc: 0, minor: false, suffix: 'add9', bassPc: null });
    expect(transposeChord('E', 2, false)).toBe('F#');
    expect(transposeChord('C#m', -1, false)).toBe('Cm');
    expect(transposeChord('C', -3, true)).toBe('A');
    expect(transposeChord('G', 3, true)).toBe('Bb');
    expect(transposeChord('D/F#', 2, false)).toBe('E/G#');
    expect(transposeChord('Cadd9', 2, false)).toBe('Dadd9');
    expect(transposeChord('Bm7', -2, false)).toBe('Am7');
    expect(transposeChord('N.C.', 4, false)).toBe('N.C.');
    expect(transposeChord('A', 6, true)).toBe('Eb');
    expect(transposeChord('A', -6, false)).toBe('D#');
    expect(transposeKey('C', 'major', 5)).toEqual({ key: 'F', scale: 'major', preferFlats: true });
  });

  it('prefers extra voicings (UG applicature) before local rich shapes and triad fallback', () => {
    const customVoicing = [
      { label: 'Custom', frets: [2, 5, 4, 2, 3, 2] as [number, number, number, number, number, number], fingers: [1, 4, 3, 1, 2, 1] as [number, number, number, number, number, number], baseFret: 2 },
    ];
    expect(getVoicingsForChord('D/F#', { 'D/F#': customVoicing })[0]!.label).toBe('Custom');
    expect(getVoicingsForChord('D/F#')[0]!.label).toBe('Open');
    expect(getVoicingsForChord('Cadd9')[0]!.frets).toEqual([-1, 3, 2, 0, 3, 3]);
    expect(getVoicingsForChord('F#sus4').length).toBeGreaterThan(0);
  });

  it('provides valid 6-string voicings for all 24 major and minor chords and enharmonics', () => {
    for (const root of [...SHARP_NAMES, ...FLAT_NAMES]) {
      for (const suffix of ['', 'm']) {
        const voicings = getVoicingsForChord(`${root}${suffix}`);
        expect(voicings.length, `missing voicing for ${root}${suffix}`).toBeGreaterThan(0);
        for (const v of voicings) {
          expect(v.frets).toHaveLength(6);
          expect(v.fingers).toHaveLength(6);
          expect(v.baseFret).toBeGreaterThanOrEqual(1);
        }
      }
    }
    expect(getVoicingsForChord('N.C.')).toEqual([]);
  });

  it('suggests Smart Capo for barre-heavy keys and skips already open keys', () => {
    const ebMajorSong = [
      { startSec: 0, endSec: 4, chord: 'Eb', confidence: 0.9 },
      { startSec: 4, endSec: 8, chord: 'Bb', confidence: 0.9 },
      { startSec: 8, endSec: 12, chord: 'Cm', confidence: 0.9 },
      { startSec: 12, endSec: 16, chord: 'Ab', confidence: 0.9 },
    ];
    // Capo 1 -> D/A/Bm/G (75% open), preferred over Capo 3 -> C/G/Am/F (also 75% open).
    const ebSuggestion = suggestCapo(ebMajorSong, 0);
    expect(ebSuggestion).not.toBeNull();
    expect(ebSuggestion!.capo).toBe(1);
    expect(ebSuggestion!.easyPercent).toBe(75);

    const eMajorSong = [
      { startSec: 0, endSec: 4, chord: 'E', confidence: 0.9 },
      { startSec: 4, endSec: 8, chord: 'B', confidence: 0.9 },
      { startSec: 8, endSec: 12, chord: 'C#m', confidence: 0.9 },
      { startSec: 12, endSec: 16, chord: 'A', confidence: 0.9 },
    ];
    // Prefers the lowest capo (2 -> D/A/Bm/G) when tied at 75% open chords.
    const eSuggestion = suggestCapo(eMajorSong, 0);
    expect(eSuggestion).not.toBeNull();
    expect(eSuggestion!.capo).toBe(2);
    expect(eSuggestion!.easyPercent).toBe(75);

    const cMajorSong = [
      { startSec: 0, endSec: 4, chord: 'C', confidence: 0.9 },
      { startSec: 4, endSec: 8, chord: 'G', confidence: 0.9 },
      { startSec: 8, endSec: 12, chord: 'Am', confidence: 0.9 },
      { startSec: 12, endSec: 16, chord: 'F', confidence: 0.9 },
    ];
    // Capo 5 turns C/G/Am/F into G/D/Em/C (100% open vs 75% base).
    expect(suggestCapo(cMajorSong, 0)).toEqual({ capo: 5, easyPercent: 100, baseEasyPercent: 75 });

    const gMajorSong = [
      { startSec: 0, endSec: 4, chord: 'G', confidence: 0.9 },
      { startSec: 4, endSec: 8, chord: 'D', confidence: 0.9 },
      { startSec: 8, endSec: 12, chord: 'Em', confidence: 0.9 },
      { startSec: 12, endSec: 16, chord: 'C', confidence: 0.9 },
    ];
    expect(suggestCapo(gMajorSong, 0)).toBeNull();
  });
});

describe('chordTimeline', () => {
  it('gates silent frames to N.C., smooths single-frame flicker, and merges consecutive chords', () => {
    const hopSec = 0.25;
    const rawChords = [
      'C', 'C', 'C', 'C',
      'C', 'C', 'C', 'G', 'C', 'C', 'C', 'C',
      'G', 'G', 'G', 'G', 'G', 'G', 'G', 'G',
      'Am', 'Am', 'Am', 'Am', 'Am', 'Am', 'Am', 'Am',
    ];
    const strengths = rawChords.map((c, i) => (i === 7 ? 0.25 : c === 'G' ? 0.85 : 0.9));
    const rmsFrames = rawChords.map((_, i) => (i < 4 ? 0.002 : 0.12));

    const segments = buildChordTimeline({
      rawChords,
      strengths,
      rmsFrames,
      hopSec,
      durationSec: rawChords.length * hopSec,
      key: 'C',
      scale: 'major',
    });

    expect(segments.map((s) => s.chord)).toEqual(['N.C.', 'C', 'G', 'Am']);
    expect(segments[0]!.startSec).toBe(0);
    expect(segments[segments.length - 1]!.endSec).toBeCloseTo(rawChords.length * hopSec, 3);
  });

  it('binary searches active chord, progress, and next 2 distinct upcoming chords', () => {
    const segments = [
      { startSec: 0, endSec: 4, chord: 'E', confidence: 0.9 },
      { startSec: 4, endSec: 8, chord: 'B', confidence: 0.9 },
      { startSec: 8, endSec: 12, chord: 'N.C.', confidence: 0 },
      { startSec: 12, endSec: 16, chord: 'C#m', confidence: 0.9 },
      { startSec: 16, endSec: 20, chord: 'A', confidence: 0.9 },
    ];

    const hit = chordAtTime(segments, 6);
    expect(hit.index).toBe(1);
    expect(hit.segment?.chord).toBe('B');
    expect(hit.progress).toBeCloseTo(0.5, 4);
    expect(hit.next.map((s) => s.chord)).toEqual(['C#m', 'A']);

    const endHit = chordAtTime(segments, 25);
    expect(endHit.segment?.chord).toBe('A');
    expect(endHit.progress).toBe(1);
    expect(endHit.next).toEqual([]);

    // Gap between segments uses monotonic upper-bound instead of jumping to the end.
    const gapped = [
      { startSec: 0, endSec: 2, chord: 'D', confidence: 0.9 },
      { startSec: 3, endSec: 6, chord: 'G', confidence: 0.9 },
      { startSec: 6.1, endSec: 10, chord: 'A', confidence: 0.9 },
    ];
    expect(chordAtTime(gapped, 2.5).index).toBe(0);
    expect(chordAtTime(gapped, 2.5).segment?.chord).toBe('D');
    expect(chordAtTime(gapped, 6.05).index).toBe(1);
    expect(chordAtTime(gapped, 6.05).segment?.chord).toBe('G');
  });
});
