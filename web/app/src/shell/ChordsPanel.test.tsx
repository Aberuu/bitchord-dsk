// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChordAnalysisState } from '@/playback/chords/types';
import { usePlayer } from '@/state/player';
import { ChordsPanel } from './ChordsPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockState: ChordAnalysisState = {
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

const requestSpy = vi.fn();

vi.mock('@/playback/chords/chordAnalyzer', () => ({
  chordAnalyzer: {
    subscribe: () => () => {},
    getState: () => mockState,
    request: (...args: unknown[]) => requestSpy(...args),
  },
}));

vi.mock('@/playback/chords/liveChordDetector', () => ({
  startLiveChordDetection: () => () => {},
}));

describe('ChordsPanel', () => {
  let host: HTMLDivElement;
  let root: Root;
  let seekSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    requestSpy.mockReset();
    seekSpy = vi.fn();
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

  it('renders synced chord, SVG fretboard, applies Transpose and Smart Capo, seeks timeline, and toggles With lyrics', async () => {
    const toggleLyricsSpy = vi.fn();

    await act(async () => {
      root.render(<ChordsPanel variant="full" onToggleWithLyrics={toggleLyricsSpy} />);
    });

    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    expect(requestSpy).toHaveBeenCalledWith('song-chords-1');
    expect(host.textContent).toContain('Key: E major');
    expect(host.querySelector('svg[aria-label*="E guitar chord diagram"]')).not.toBeNull();

    // Transpose up by +2 semitones: E -> F# and key E major -> F# major.
    const transposeUp = host.querySelector<HTMLButtonElement>('button[aria-label="Transpose up"]')!;
    await act(async () => {
      transposeUp.click();
      transposeUp.click();
    });
    expect(host.textContent).toContain('Key: F# major');
    expect(host.querySelector('svg[aria-label*="F# guitar chord diagram"]')).not.toBeNull();

    // Reset transpose, then apply Smart Capo (E major -> lowest tied Capo 2 -> D shapes).
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Reset transpose"]')!.click();
    });
    const capoSuggestion = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Use Capo 2'),
    );
    expect(capoSuggestion).toBeTruthy();
    await act(async () => {
      capoSuggestion!.click();
    });
    expect(host.querySelector('svg[aria-label*="D guitar chord diagram"]')).not.toBeNull();

    // Clicking a timeline chord seeks to its startSec.
    const chordButtons = host.querySelectorAll<HTMLButtonElement>('[data-chord-idx]');
    expect(chordButtons.length).toBe(4);
    await act(async () => {
      chordButtons[2]!.click();
    });
    expect(seekSpy).toHaveBeenCalledWith(8);

    // Clicking "With lyrics" calls callback.
    const withLyricsBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('With lyrics'),
    );
    expect(withLyricsBtn).toBeTruthy();
    await act(async () => {
      withLyricsBtn!.click();
    });
    expect(toggleLyricsSpy).toHaveBeenCalledTimes(1);
  });
});
