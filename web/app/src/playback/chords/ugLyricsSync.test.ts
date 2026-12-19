import { describe, expect, it } from 'vitest';
import { line } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import type { WebChordSheet } from './types';
import { collectStaticChordSegments, syncUgSheetWithLyrics } from './ugLyricsSync';

const sampleSheet: WebChordSheet = {
  videoId: 'vid-sync-1',
  source: 'ultimate-guitar',
  title: 'Demo',
  artist: 'Artist',
  url: 'https://tabs.ultimate-guitar.com/tab/artist/demo-chords-1',
  version: 1,
  rating: 4.9,
  votes: 100,
  key: 'D',
  scale: 'major',
  originalCapo: 0,
  tuning: 'E A D G B E',
  applicature: {},
  alternatives: [],
  fetchedAt: 1,
  lines: [
    { kind: 'section', label: 'Intro' },
    { kind: 'chords', chords: ['D', 'G'] },
    { kind: 'section', label: 'Chorus' },
    {
      kind: 'lyric',
      text: 'Hold on tight tonight',
      words: [
        { text: 'Hold', chords: ['D'] },
        { text: 'on', chords: [] },
        { text: 'tight', chords: ['A'] },
        { text: 'tonight', chords: [] },
      ],
    },
    {
      kind: 'lyric',
      text: 'Walking down the road',
      words: [
        { text: 'Walking', chords: ['Bm'] },
        { text: 'down', chords: [] },
        { text: 'the', chords: [] },
        { text: 'road', chords: ['G'] },
      ],
    },
    { kind: 'section', label: 'Chorus' },
    {
      kind: 'lyric',
      text: 'Hold on tight tonight',
      words: [
        { text: 'Hold', chords: ['D'] },
        { text: 'on', chords: [] },
        { text: 'tight', chords: ['A'] },
        { text: 'tonight', chords: [] },
      ],
    },
    { kind: 'section', label: 'Outro' },
    { kind: 'chords', chords: ['D'] },
  ],
};

describe('ugLyricsSync', () => {
  it('aligns repeated choruses monotonically and builds timed segments for Intro, Chorus, and Outro', () => {
    const lyrics: LyricsResult = {
      source: 'lrc-red',
      label: 'lrc.red',
      ttml: '',
      wordSynced: false,
      synced: true,
      lines: [
        line(6000, 'Hold on tight tonight'),
        line(12000, 'Walking down the road'),
        line(24000, 'Hold on tight tonight'),
      ],
    };

    const result = syncUgSheetWithLyrics(sampleSheet, lyrics, 36);
    expect(result.synced).toBe(true);
    expect(result.segments.map((s) => s.chord)).toEqual(['D', 'G', 'D', 'A', 'Bm', 'G', 'D', 'A', 'D']);

    const lyricRows = result.rows.filter((r) => r.kind === 'lyric');
    expect(lyricRows).toHaveLength(3);
    expect(lyricRows[0]!.startSec).toBeCloseTo(6, 2);
    expect(lyricRows[1]!.startSec).toBeCloseTo(12, 2);
    expect(lyricRows[2]!.startSec).toBeCloseTo(24, 2);

    const sectionLabels = result.rows
      .filter((r) => r.kind === 'section' || r.kind === 'instrumental')
      .map((r) => r.label);
    expect(sectionLabels).toEqual(['Intro', 'Chorus', 'Chorus', 'Outro']);
  });

  it('returns static rows with empty segments when synced lyrics are unavailable', () => {
    const result = syncUgSheetWithLyrics(sampleSheet, null, 36);
    expect(result.synced).toBe(false);
    expect(result.segments).toEqual([]);
    expect(result.rows.length).toBeGreaterThan(0);

    const staticSegs = collectStaticChordSegments(sampleSheet);
    expect(staticSegs.map((s) => s.chord)).toEqual(['D', 'G', 'D', 'A', 'Bm', 'G', 'D', 'A', 'D']);
  });
});
