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
  it('aligns repeated choruses monotonically and builds non-overlapping segments for Intro, Chorus, and Outro', () => {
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
    expect(result.versionMismatch).toBe(false);
    expect(result.segments.map((s) => s.chord)).toEqual(['D', 'G', 'D', 'A', 'Bm', 'G', 'D', 'A', 'D']);

    for (let i = 1; i < result.segments.length; i++) {
      expect(result.segments[i]!.startSec).toBeGreaterThanOrEqual(result.segments[i - 1]!.endSec);
    }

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

  it('handles 2-to-1 split UG lines and 1-to-2 merged UG lines with word-level timing', () => {
    const splitSheet: WebChordSheet = {
      ...sampleSheet,
      lines: [
        {
          kind: 'lyric',
          text: 'Nama yang sama bertahan',
          words: [
            { text: 'Nama', chords: ['A'] },
            { text: 'yang', chords: [] },
            { text: 'sama', chords: [] },
            { text: 'bertahan', chords: [] },
          ],
        },
        {
          kind: 'lyric',
          text: 'dalam ruangan hening',
          words: [
            { text: 'dalam', chords: ['B'] },
            { text: 'ruangan', chords: [] },
            { text: 'hening', chords: ['C#m'] },
          ],
        },
        {
          kind: 'lyric',
          text: 'Tanpa suara bertahan tak bergeming',
          words: [
            { text: 'Tanpa', chords: ['A'] },
            { text: 'suara', chords: [] },
            { text: 'bertahan', chords: [] },
            { text: 'tak', chords: ['B'] },
            { text: 'bergeming', chords: ['C#m'] },
          ],
        },
      ],
    };

    const lyrics: LyricsResult = {
      source: 'lrc-red',
      label: 'lrc.red',
      ttml: '',
      wordSynced: true,
      synced: true,
      lines: [
        line(4000, 'Nama yang sama bertahan dalam ruangan hening', {
          sungUntilMs: 10000,
          words: [
            { startMs: 4000, endMs: 4800, text: 'Nama', syllables: [] },
            { startMs: 4800, endMs: 5400, text: 'yang', syllables: [] },
            { startMs: 5400, endMs: 6200, text: 'sama', syllables: [] },
            { startMs: 6200, endMs: 7000, text: 'bertahan', syllables: [] },
            { startMs: 7200, endMs: 8000, text: 'dalam', syllables: [] },
            { startMs: 8000, endMs: 9000, text: 'ruangan', syllables: [] },
            { startMs: 9000, endMs: 10000, text: 'hening', syllables: [] },
          ],
        }),
        line(10500, 'Tanpa suara bertahan', { sungUntilMs: 13000 }),
        line(13000, 'tak bergeming', { sungUntilMs: 15500 }),
      ],
    };

    const result = syncUgSheetWithLyrics(splitSheet, lyrics, 20);
    expect(result.synced).toBe(true);
    expect(result.versionMismatch).toBe(false);
    const lyricRows = result.rows.filter((r) => r.kind === 'lyric');
    expect(lyricRows).toHaveLength(3);
    expect(lyricRows[0]!.startSec).toBeCloseTo(4, 1);
    expect(lyricRows[1]!.startSec).toBeCloseTo(7.2, 1);
    expect(lyricRows[2]!.startSec).toBeCloseTo(10.5, 1);
    expect(lyricRows[2]!.endSec).toBeCloseTo(15.5, 1);

    // Non-overlapping segments even when chords sit closely together.
    for (let i = 1; i < result.segments.length; i++) {
      expect(result.segments[i]!.startSec).toBeGreaterThanOrEqual(result.segments[i - 1]!.endSec);
    }
  });

  it('flags versionMismatch when synced lyrics do not correspond to the UG tab', () => {
    const ugSheet: WebChordSheet = {
      ...sampleSheet,
      lines: [
        { kind: 'lyric', text: 'Completely unrelated opening line', words: [{ text: 'Completely', chords: ['C'] }] },
        { kind: 'lyric', text: 'Another totally different verse', words: [{ text: 'Another', chords: ['G'] }] },
        { kind: 'lyric', text: 'Words that never show up', words: [{ text: 'Words', chords: ['Am'] }] },
        { kind: 'lyric', text: 'Ending with foreign stanza', words: [{ text: 'Ending', chords: ['F'] }] },
      ],
    };
    const lyrics: LyricsResult = {
      source: 'lrc-red',
      label: 'lrc.red',
      ttml: '',
      wordSynced: false,
      synced: true,
      lines: [
        line(0, 'Malam sunyi di ujung jalan'),
        line(5000, 'Langkah kaki terdengar pelan'),
        line(10000, 'Angin dingin menyapa jiwa'),
        line(15000, 'Hingga fajar tiba kembali'),
      ],
    };

    const result = syncUgSheetWithLyrics(ugSheet, lyrics, 24);
    expect(result.synced).toBe(false);
    expect(result.versionMismatch).toBe(true);
    expect(result.rows).toEqual([]);
    expect(result.segments).toEqual([]);
  });

  it('returns static rows with empty segments when synced lyrics are unavailable', () => {
    const result = syncUgSheetWithLyrics(sampleSheet, null, 36);
    expect(result.synced).toBe(false);
    expect(result.versionMismatch).toBe(false);
    expect(result.segments).toEqual([]);
    expect(result.rows.length).toBeGreaterThan(0);

    const staticSegs = collectStaticChordSegments(sampleSheet);
    expect(staticSegs.map((s) => s.chord)).toEqual(['D', 'G', 'D', 'A', 'Bm', 'G', 'D', 'A', 'D']);
  });
});
