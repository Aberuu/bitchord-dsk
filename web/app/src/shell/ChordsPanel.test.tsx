// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { line } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import type { ChordSheetRow } from '@/playback/chords/chordLyricsAlign';
import type { ChordAnalysisState, WebChordSheet } from '@/playback/chords/types';
import type { ChordSheetState } from '@/playback/chords/useChordSheet';
import { usePlayer } from '@/state/player';
import { ChordLyricsSheet } from './ChordLyricsSheet';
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

let mockUgState: ChordSheetState = { status: 'missing', sheet: null, error: null, missingReason: 'not-found' };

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
    mockUgState = { status: 'missing', sheet: null, error: null, missingReason: 'not-found' };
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

  it('shows honest Chords not available state without auto-running local audio decoding', async () => {
    await act(async () => {
      root.render(<ChordsPanel variant="full" />);
    });
    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    expect(requestSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[aria-label="Chords unavailable"]')).not.toBeNull();
    expect(host.textContent).toContain('Chords not available');
    expect(host.textContent).toContain('No chord sheet is available for this track yet.');

    // Explicit opt-in starts local audio estimation.
    const optInBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Try audio estimate'),
    )!;
    await act(async () => {
      optInBtn.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    expect(requestSpy).toHaveBeenCalledWith('song-chords-1');
    expect(host.textContent).toContain('Key: E major');
    expect(host.textContent).toContain('Audio estimate');
    const sheet = host.querySelector('[aria-label="Chord over lyrics sheet"]')!;
    expect(sheet).not.toBeNull();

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
  });

  it('reports version unavailable when UG sheet lyrics do not match the playing track', async () => {
    const mismatchedSheet: WebChordSheet = {
      ...mockUgSheet,
      lines: [
        { kind: 'lyric', text: 'Completely unrelated line one', words: [{ text: 'Completely', chords: ['D'] }] },
        { kind: 'lyric', text: 'Completely unrelated line two', words: [{ text: 'Completely', chords: ['G'] }] },
        { kind: 'lyric', text: 'Completely unrelated line three', words: [{ text: 'Completely', chords: ['A'] }] },
        { kind: 'lyric', text: 'Completely unrelated line four', words: [{ text: 'Completely', chords: ['Bm'] }] },
      ],
    };
    mockUgState = { status: 'ready', sheet: mismatchedSheet, error: null, missingReason: null };
    mockLyrics = {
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

    await act(async () => {
      root.render(<ChordsPanel variant="full" />);
    });

    expect(requestSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Chords not available');
    expect(host.textContent).toContain('Chords for this version of the track are not available.');
  });

  it('renders Ultimate Guitar sheet with rich slash chords, version switch, source toggle, and skips local decoding', async () => {
    mockUgState = { status: 'ready', sheet: mockUgSheet, error: null, missingReason: null };

    await act(async () => {
      root.render(<ChordsPanel variant="full" />);
    });
    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    expect(requestSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Key: D major');
    expect(host.textContent).toContain('UG Synced');
    expect(host.querySelector('[data-section-label="Verse 1"]')).not.toBeNull();
    expect(host.querySelector('[data-section-label="Chorus"]')).not.toBeNull();
    const sheet = host.querySelector('[aria-label="Chord over lyrics sheet"]')!;
    expect(sheet.querySelector('[data-chord-seg="1"]')?.textContent).toBe('D/F#');

    const transposeUp = host.querySelector<HTMLButtonElement>('button[aria-label="Transpose up"]')!;
    await act(async () => {
      transposeUp.click();
      transposeUp.click();
    });
    expect(host.textContent).toContain('Key: E major');
    expect(sheet.querySelector('[data-chord-seg="1"]')?.textContent).toBe('E/G#');
    expect(sheet.querySelector('[data-chord-seg="2"]')?.textContent).toBe('C#m');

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

    // Switching source to Audio estimate triggers local analyzer while preserving +2 transpose (E -> F#).
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('button[aria-label="Switch chord source to Audio estimate"]')!
        .click();
    });
    expect(requestSpy).toHaveBeenCalledWith('song-chords-1');
    expect(host.textContent).toContain('Key: F# major');
  });

  it('supports static click-to-preview diagrams when UG sheet has no timed lyrics', async () => {
    mockUgState = { status: 'ready', sheet: mockUgSheet, error: null, missingReason: null };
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

  it('falls back to the timestamp chord grid when user opts into audio estimate without lyrics', async () => {
    mockLyrics = null;
    await act(async () => {
      root.render(<ChordsPanel variant="full" />);
    });
    const optInBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Try audio estimate'),
    )!;
    await act(async () => {
      optInBtn.click();
    });
    expect(host.querySelector('[aria-label="Chord over lyrics sheet"]')).toBeNull();
    expect(host.querySelector('[aria-label="Chord progression timeline"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-chord-idx]').length).toBe(4);
  });

  it('ignores programmatic scroll events and pauses auto-scroll only on user input with Follow song button', async () => {
    const rows: ChordSheetRow[] = [
      {
        kind: 'lyric',
        id: 'r0',
        startSec: 0,
        endSec: 4,
        breakBefore: false,
        words: [{ text: 'Line0', startSec: 0, endSec: 4, chords: [{ segmentIndex: 0, chord: 'D', startSec: 0, endSec: 4 }] }],
      },
      {
        kind: 'lyric',
        id: 'r1',
        startSec: 4,
        endSec: 8,
        breakBefore: false,
        words: [{ text: 'Line1', startSec: 4, endSec: 8, chords: [{ segmentIndex: 1, chord: 'G', startSec: 4, endSec: 8 }] }],
      },
    ];

    await act(async () => {
      root.render(
        <ChordLyricsSheet
          rows={rows}
          activeSegmentIndex={0}
          activeRowIdx={0}
          effectiveShift={0}
          preferFlats={false}
          onSeek={() => {}}
          synced
        />,
      );
    });

    const scroller = host.querySelector<HTMLDivElement>('[aria-label="Chord over lyrics sheet"]')!;
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy;

    // A programmatic scroll event must NOT pause auto-scroll or show Follow song.
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      root.render(
        <ChordLyricsSheet
          rows={rows}
          activeSegmentIndex={1}
          activeRowIdx={1}
          effectiveShift={0}
          preferFlats={false}
          onSeek={() => {}}
          synced
        />,
      );
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('Follow song');

    // A real wheel gesture pauses auto-scroll and shows the Follow song button.
    scrollToSpy.mockClear();
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }));
    });
    expect(host.textContent).toContain('Follow song');
    await act(async () => {
      root.render(
        <ChordLyricsSheet
          rows={rows}
          activeSegmentIndex={0}
          activeRowIdx={0}
          effectiveShift={0}
          preferFlats={false}
          onSeek={() => {}}
          synced
        />,
      );
    });
    expect(scrollToSpy).not.toHaveBeenCalled();

    // Clicking Follow song resumes immediately and scrolls right back.
    const followBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Follow song'),
    )!;
    await act(async () => {
      followBtn.click();
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('Follow song');
  });
});
