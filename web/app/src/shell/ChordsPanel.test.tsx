// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { line } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import type { ChordAnalysisState, WebChordSheet } from '@/playback/chords/types';
import type { ChordSheetState } from '@/playback/chords/useChordSheet';
import { usePlayer } from '@/state/player';
import { ChordsPanel } from './ChordsPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockAudioState: ChordAnalysisState = {
  status: 'ready',
  liveChord: null,
  error: null,
  data: {
    videoId: 'song-chords-1',
    version: 1,
    key: 'E',
    scale: 'major',
    durationSec: 16,
    analyzedAt: 1,
    segments: [
      { startSec: 0, endSec: 4, chord: 'E', confidence: 0.9 },
      { startSec: 4, endSec: 8, chord: 'B', confidence: 0.88 },
      { startSec: 8, endSec: 12, chord: 'C#m', confidence: 0.91 },
      { startSec: 12, endSec: 16, chord: 'A', confidence: 0.9 },
    ],
  },
};

const mockUgSheet: WebChordSheet = {
  videoId: 'song-chords-1',
  source: 'ultimate-guitar',
  title: 'Pesisir',
  artist: 'Hindia',
  url: 'https://tabs.ultimate-guitar.com/tab/hindia/pesisir-chords-1',
  version: 1,
  rating: 4.9,
  votes: 120,
  key: 'D',
  scale: 'major',
  originalCapo: 0,
  tuning: 'E A D G B E',
  applicature: {
    'D/F#': [
      {
        label: 'UG Barre 2fr',
        frets: [2, 5, 4, 2, 3, 2],
        fingers: [1, 4, 3, 1, 2, 1],
        baseFret: 2,
        barre: { fret: 2, fromString: 0, toString: 5 },
      },
    ],
  },
  alternatives: [
    {
      id: 1,
      title: 'Pesisir',
      artist: 'Hindia',
      url: 'https://tabs.ultimate-guitar.com/tab/hindia/pesisir-chords-1',
      version: 1,
      rating: 4.9,
      votes: 120,
    },
    {
      id: 2,
      title: 'Pesisir',
      artist: 'Hindia',
      url: 'https://tabs.ultimate-guitar.com/tab/hindia/pesisir-chords-2',
      version: 2,
      rating: 4.7,
      votes: 45,
    },
  ],
  lines: [
    { kind: 'section', label: 'Verse 1' },
    {
      kind: 'lyric',
      text: 'One ticket out of here',
      words: [
        { text: 'One', chords: ['D'] },
        { text: 'ticket', chords: [] },
        { text: 'out', chords: ['D/F#'] },
        { text: 'of', chords: [] },
        { text: 'here', chords: [] },
      ],
    },
    { kind: 'section', label: 'Chorus' },
    {
      kind: 'lyric',
      text: 'Out on your own',
      words: [
        { text: 'Out', chords: ['Bm'] },
        { text: 'on', chords: [] },
        { text: 'your', chords: ['G'] },
        { text: 'own', chords: [] },
      ],
    },
  ],
  fetchedAt: 1,
};

let mockLyrics: LyricsResult | null = {
  source: 'lrc-red',
  label: 'lrc.red',
  ttml: '',
  wordSynced: true,
  synced: true,
  lines: [
    line(0, 'One ticket out of here', {
      sungUntilMs: 8000,
      words: [
        { startMs: 0, endMs: 1800, text: 'One', syllables: [] },
        { startMs: 1800, endMs: 3600, text: 'ticket', syllables: [] },
        { startMs: 3900, endMs: 5500, text: 'out', syllables: [] },
        { startMs: 5500, endMs: 6800, text: 'of', syllables: [] },
        { startMs: 6800, endMs: 8000, text: 'here', syllables: [] },
      ],
    }),
    line(8000, 'Out on your own', {
      sungUntilMs: 16000,
      words: [
        { startMs: 8000, endMs: 10000, text: 'Out', syllables: [] },
        { startMs: 10000, endMs: 11800, text: 'on', syllables: [] },
        { startMs: 12000, endMs: 14000, text: 'your', syllables: [] },
        { startMs: 14000, endMs: 16000, text: 'own', syllables: [] },
      ],
    }),
  ],
};

let mockUgState: ChordSheetState = { status: 'missing', sheet: null, error: null };

const requestSpy = vi.fn();
const ugRequestSpy = vi.fn();
const selectVersionSpy = vi.fn();

vi.mock('@/lyrics/useLyrics', () => ({
  useLyrics: () => ({ data: mockLyrics }),
}));

vi.mock('@/playback/chords/chordAnalyzer', () => ({
  chordAnalyzer: {
    subscribe: () => () => {},
    getState: () => mockAudioState,
    request: (...args: unknown[]) => requestSpy(...args),
  },
}));

vi.mock('@/playback/chords/useChordSheet', () => ({
  useChordSheet: () => mockUgState,
  chordSheetStore: {
    request: (...args: unknown[]) => ugRequestSpy(...args),
    selectVersion: (...args: unknown[]) => selectVersionSpy(...args),
  },
}));

vi.mock('@/playback/chords/liveChordDetector', () => ({
  startLiveChordDetection: () => () => {},
}));

describe('ChordsPanel', () => {
  let host: HTMLDivElement;
  let root: Root;
  let seekSpy: ReturnType<typeof vi.fn>;
  const defaultLyrics = mockLyrics;

  beforeEach(() => {
    vi.useFakeTimers();
    requestSpy.mockReset();
    ugRequestSpy.mockReset();
    selectVersionSpy.mockReset();
    seekSpy = vi.fn();
    mockLyrics = defaultLyrics;
    mockUgState = { status: 'missing', sheet: null, error: null };
    usePlayer.setState({
      nowPlaying: {
        videoId: 'song-chords-1',
        title: 'Pesisir',
        artist: 'Hindia',
        artworkUrl: null,
        durationSec: 16,
        streamInfo: null,
        stream: null,
      },
      seek: seekSpy as unknown as (sec: number) => void,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
  });

  it('falls back to local audio analysis when Ultimate Guitar misses, with Transpose, Smart Capo, and diagram toggle', async () => {
    const toggleLyricsSpy = vi.fn();

    await act(async () => {
      root.render(<ChordsPanel variant="full" onToggleWithLyrics={toggleLyricsSpy} />);
    });
    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    expect(requestSpy).toHaveBeenCalledWith('song-chords-1');
    expect(host.textContent).toContain('Key: E major');
    const sheet = host.querySelector('[aria-label="Chord over lyrics sheet"]')!;
    expect(sheet).not.toBeNull();
    expect(host.querySelector('svg[aria-label*="E guitar chord diagram"]')).not.toBeNull();

    const transposeUp = host.querySelector<HTMLButtonElement>('button[aria-label="Transpose up"]')!;
    await act(async () => {
      transposeUp.click();
      transposeUp.click();
    });
    expect(host.textContent).toContain('Key: F# major');
    expect(sheet.querySelector('[data-chord-seg="0"]')?.textContent).toBe('F#');
    expect(sheet.querySelector('[data-chord-seg="2"]')?.textContent).toBe('D#m');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Reset transpose"]')!.click();
    });
    const capoSuggestion = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Use Capo 2'),
    );
    await act(async () => {
      capoSuggestion!.click();
    });
    expect(sheet.querySelector('[data-chord-seg="0"]')?.textContent).toBe('D');

    await act(async () => {
      sheet.querySelector<HTMLButtonElement>('[data-chord-seg="2"]')!.click();
    });
    expect(seekSpy).toHaveBeenCalledWith(8);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Hide chord diagram"]')!.click();
    });
    expect(host.querySelector('svg[aria-label*="guitar chord diagram"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Show chord diagram"]')!.click();
    });
    expect(host.querySelector('svg[aria-label*="D guitar chord diagram"]')).not.toBeNull();

    await act(async () => {
      Array.from(host.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('With lyrics'))!
        .click();
    });
    expect(toggleLyricsSpy).toHaveBeenCalledTimes(1);
  });

  it('renders Ultimate Guitar sheet with rich slash chords, version switch, source toggle, and skips local decoding', async () => {
    mockUgState = { status: 'ready', sheet: mockUgSheet, error: null };

    await act(async () => {
      root.render(<ChordsPanel variant="full" />);
    });
    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    // Local Essentia analyzer must not run while UG sheet is active.
    expect(requestSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Key: D major');
    expect(host.textContent).toContain('UG Synced');
    expect(host.querySelector('[data-section-label="Verse 1"]')).not.toBeNull();
    expect(host.querySelector('[data-section-label="Chorus"]')).not.toBeNull();
    const sheet = host.querySelector('[aria-label="Chord over lyrics sheet"]')!;
    expect(sheet.querySelector('[data-chord-seg="1"]')?.textContent).toBe('D/F#');

    // Transpose +2 keeps slash bass shifted (D/F# -> E/G#, Bm -> C#m).
    const transposeUp = host.querySelector<HTMLButtonElement>('button[aria-label="Transpose up"]')!;
    await act(async () => {
      transposeUp.click();
      transposeUp.click();
    });
    expect(host.textContent).toContain('Key: E major');
    expect(sheet.querySelector('[data-chord-seg="1"]')?.textContent).toBe('E/G#');
    expect(sheet.querySelector('[data-chord-seg="2"]')?.textContent).toBe('C#m');

    // Version picker calls selectVersion on the store.
    const versionSelect = host.querySelector<HTMLSelectElement>(
      'select[aria-label="Ultimate Guitar tab version"]',
    )!;
    await act(async () => {
      versionSelect.value = 'https://tabs.ultimate-guitar.com/tab/hindia/pesisir-chords-2';
      versionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(selectVersionSpy).toHaveBeenCalledWith(
      { videoId: 'song-chords-1', title: 'Pesisir', artist: 'Hindia' },
      'https://tabs.ultimate-guitar.com/tab/hindia/pesisir-chords-2',
    );

    // Switching source to Audio triggers local analyzer while preserving +2 transpose (E -> F#).
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('button[aria-label="Switch chord source to Audio analysis"]')!
        .click();
    });
    expect(requestSpy).toHaveBeenCalledWith('song-chords-1');
    expect(host.textContent).toContain('Key: F# major');
  });

  it('supports static click-to-preview diagrams when UG sheet has no timed lyrics', async () => {
    mockUgState = { status: 'ready', sheet: mockUgSheet, error: null };
    mockLyrics = null;

    await act(async () => {
      root.render(<ChordsPanel variant="full" />);
    });

    expect(host.textContent).toContain('Selected chord');
    expect(host.textContent).toContain('Ultimate Guitar');
    const sheet = host.querySelector('[aria-label="Chord over lyrics sheet"]')!;
    await act(async () => {
      sheet.querySelector<HTMLButtonElement>('[data-chord-seg="1"]')!.click();
    });
    expect(seekSpy).not.toHaveBeenCalled();
    expect(host.querySelector('svg[aria-label*="D/F# guitar chord diagram (UG Barre 2fr)"]')).not.toBeNull();
  });

  it('falls back gracefully to the timestamp chord grid when lyrics and UG are both unavailable', async () => {
    mockLyrics = null;
    await act(async () => {
      root.render(<ChordsPanel variant="full" />);
    });
    expect(host.querySelector('[aria-label="Chord over lyrics sheet"]')).toBeNull();
    expect(host.querySelector('[aria-label="Chord progression timeline"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-chord-idx]').length).toBe(4);
  });
});
