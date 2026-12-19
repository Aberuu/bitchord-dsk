import { describe, expect, it } from 'vitest';
import type { LyricsResult } from '@/lyrics/repository';
import { line } from '@/lyrics/model';
import { activeRowIndex, alignChordsToLyrics } from './chordLyricsAlign';
import type { ChordSegment } from './types';

function makeLyrics(partial: Partial<LyricsResult>): LyricsResult {
  return {
    source: 'lrc-red',
    label: 'lrc.red',
    lines: [],
    ttml: '',
    wordSynced: false,
    synced: true,
    ...partial,
  };
}

describe('chordLyricsAlign', () => {
  it('returns empty rows when lyrics or chords are missing', () => {
    const chords: ChordSegment[] = [{ startSec: 0, endSec: 4, chord: 'D', confidence: 0.9 }];
    expect(alignChordsToLyrics(chords, null)).toEqual([]);
    expect(alignChordsToLyrics([], makeLyrics({ lines: [line(0, 'Hello')] }))).toEqual([]);
    expect(alignChordsToLyrics(chords, makeLyrics({ lines: [] }))).toEqual([]);
  });

  it('aligns chords onto exact word-synced positions and inserts Intro, Instrumental, stanza break, and Outro', () => {
    const segments: ChordSegment[] = [
      { startSec: 0, endSec: 2, chord: 'N.C.', confidence: 0 },
      { startSec: 2, endSec: 5, chord: 'D', confidence: 0.9 },
      { startSec: 5, endSec: 9, chord: 'G', confidence: 0.9 },
      { startSec: 9, endSec: 12, chord: 'A', confidence: 0.9 },
      { startSec: 12, endSec: 16, chord: 'Bm', confidence: 0.9 },
      { startSec: 16, endSec: 20, chord: 'G', confidence: 0.9 },
      { startSec: 20, endSec: 25, chord: 'D', confidence: 0.9 },
      { startSec: 25, endSec: 30, chord: 'A', confidence: 0.9 },
    ];

    const lyrics = makeLyrics({
      wordSynced: true,
      synced: true,
      lines: [
        line(6000, 'But you should know', {
          sungUntilMs: 11500,
          words: [
            { startMs: 6000, endMs: 7000, text: 'But', syllables: [] },
            { startMs: 7000, endMs: 8000, text: 'you', syllables: [] },
            { startMs: 8500, endMs: 10000, text: 'should', syllables: [] },
            { startMs: 10000, endMs: 11500, text: 'know', syllables: [] },
          ],
        }),
        // 2.5s stanza gap -> breakBefore: true
        line(14000, 'Out on your own', {
          sungUntilMs: 16500,
          words: [
            { startMs: 14000, endMs: 14800, text: 'Out', syllables: [] },
            { startMs: 14800, endMs: 15500, text: 'on', syllables: [] },
            { startMs: 15500, endMs: 16000, text: 'your', syllables: [] },
            { startMs: 16000, endMs: 16500, text: 'own', syllables: [] },
          ],
        }),
        // 5.5s instrumental gap (16.5s -> 22.0s)
        line(22000, 'Please call me', {
          sungUntilMs: 25500,
          words: [
            { startMs: 22000, endMs: 23000, text: 'Please', syllables: [] },
            { startMs: 23000, endMs: 24200, text: 'call', syllables: [] },
            { startMs: 24200, endMs: 25500, text: 'me', syllables: [] },
          ],
        }),
      ],
    });

    const rows = alignChordsToLyrics(segments, lyrics, 30);
    expect(rows.map((r) => (r.kind === 'instrumental' ? r.label : 'lyric'))).toEqual([
      'Intro',
      'lyric',
      'lyric',
      'Instrumental',
      'lyric',
      'Outro',
    ]);

    const intro = rows[0]!;
    if (intro.kind === 'instrumental') {
      expect(intro.chords.map((c) => c.chord)).toEqual(['D', 'G']);
    }

    const firstLyric = rows[1]!;
    expect(firstLyric.kind).toBe('lyric');
    if (firstLyric.kind === 'lyric') {
      // Carried G chord on "But", then A lands directly on "should" (8.5s-10.0s).
      expect(firstLyric.words[0]!.chords[0]).toMatchObject({ chord: 'G', carried: true });
      expect(firstLyric.words[2]!.chords[0]).toMatchObject({ chord: 'A', segmentIndex: 3 });
    }

    const secondLyric = rows[2]!;
    expect(secondLyric.breakBefore).toBe(true);

    expect(activeRowIndex(rows, 3.0, 1)).toBe(0);
    expect(activeRowIndex(rows, 9.2, 3)).toBe(1);
    expect(activeRowIndex(rows, 18.0, 5)).toBe(3);
  });

  it('interpolates word positions for line-synced LRC lyrics without word stamps', () => {
    const segments: ChordSegment[] = [
      { startSec: 0, endSec: 4, chord: 'C', confidence: 0.9 },
      { startSec: 4, endSec: 8, chord: 'G', confidence: 0.9 },
    ];
    const lyrics = makeLyrics({
      wordSynced: false,
      synced: true,
      lines: [line(0, 'Alpha beta gamma delta', { sungUntilMs: 8000 })],
    });

    const rows = alignChordsToLyrics(segments, lyrics, 8);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.kind).toBe('lyric');
    if (row.kind === 'lyric') {
      expect(row.words[0]!.chords[0]?.chord).toBe('C');
      const gWordIdx = row.words.findIndex((w) => w.chords.some((c) => c.chord === 'G'));
      expect(gWordIdx).toBeGreaterThan(0);
    }
  });

  it('distributes chords across unsynced plain lyrics', () => {
    const segments: ChordSegment[] = [
      { startSec: 0, endSec: 5, chord: 'G', confidence: 0.9 },
      { startSec: 5, endSec: 10, chord: 'D', confidence: 0.9 },
    ];
    const lyrics = makeLyrics({
      wordSynced: false,
      synced: false,
      lines: [line(0, 'First lyric line'), line(0, 'Second lyric line')],
    });
    const rows = alignChordsToLyrics(segments, lyrics, 10);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.kind).toBe('lyric');
    expect(rows[1]!.kind).toBe('lyric');
  });
});
