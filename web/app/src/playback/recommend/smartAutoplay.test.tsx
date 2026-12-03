// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import PlaybackSettingsPage from '@/pages/PlaybackSettingsPage';
import type { Candidate } from '@/playback/queue/builder';
import { asEntry } from '@/playback/queue/timeline';
import { UpNext } from '@/shell/UpNext';
import { tasteStore } from './tasteStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTrack(videoId: string, artistName = `Artist ${videoId}`, title = `Song ${videoId}`): Track {
  return {
    videoId,
    title,
    artists: [{ name: artistName, id: null }],
    album: null,
    durationSec: 210,
    explicit: false,
    thumbnail: null,
    index: null,
    plays: null,
  };
}

let radioCall = 0;
const fetchRadioMock = vi.fn(async (videoId: string) => {
  radioCall += 1;
  const tag = `${videoId}_${radioCall}`;
  const candidates: Candidate[] = Array.from({ length: 25 }, (_, i) => ({
    track: makeTrack(`${tag}_cand_${i}`, `Band ${tag} ${i}`),
    isVideo: false,
  }));
  return { candidates, seedIsVideo: false };
});

const fetchRelatedMock = vi.fn(async (_videoId: string) => ({
  candidates: [],
  similarArtists: [],
}));

vi.mock('@/data/music/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/data/music/api')>();
  return {
    ...actual,
    fetchRadio: (videoId: string) => fetchRadioMock(videoId),
    fetchRelatedTracks: (videoId: string) => fetchRelatedMock(videoId),
  };
});

async function flushUi() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

describe('Spotify-style Smart AutoPlay', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    radioCall = 0;
    localStorage.clear();
    queryClient.clear();
    fetchRadioMock.mockClear();
    fetchRelatedMock.mockClear();
    tasteStore.resetFeedback();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    act(() => root.unmount());
    host.remove();
    const { usePlayer, DEFAULT_AUTOPLAY_MODE, DEFAULT_AUTOPLAY_QUEUE_SIZE } = await import('@/state/player');
    usePlayer.getState().resetRecommendationMemory();
    usePlayer.setState({
      queue: [],
      index: -1,
      status: 'idle',
      autoplay: true,
      repeat: 'off',
      autoplayMode: DEFAULT_AUTOPLAY_MODE,
      autoplayQueueSize: DEFAULT_AUTOPLAY_QUEUE_SIZE,
    });
  });

  it('defaults to More familiar mode, persists changes, and supports Less like this & Refresh', async () => {
    const { usePlayer } = await import('@/state/player');
    expect(usePlayer.getState().autoplayMode).toBe('familiar');

    const playing = asEntry(makeTrack('anchor', 'NIKI'), 'context', { title: 'Mix', type: 'queue' }, 'anchor');
    const badAuto = asEntry(makeTrack('dislike_me', 'Skip Artist'), 'autoplay', { title: 'Radio', type: 'radio' }, 'a_bad');
    const okAuto = asEntry(makeTrack('keep_me', 'Good Artist'), 'autoplay', { title: 'Radio', type: 'radio' }, 'a_ok');
    usePlayer.setState({ queue: [playing, badAuto, okAuto], index: 0, autoplay: true, repeat: 'off', status: 'playing' });

    act(() => {
      usePlayer.getState().dislikeAutoplayTrack(1);
    });
    await flushUi();

    const stateAfterDislike = usePlayer.getState();
    expect(stateAfterDislike.queue.some((e) => e.track.videoId === 'dislike_me')).toBe(false);
    expect(tasteStore.getState().tracks.dislike_me?.dislikedUntilMs).toBeGreaterThan(Date.now());

    // Changing AutoPlay mode persists and refreshes upcoming AutoPlay suggestions cleanly.
    act(() => {
      usePlayer.getState().setAutoplayMode('balanced');
    });
    await flushUi();

    expect(usePlayer.getState().autoplayMode).toBe('balanced');
    const saved = JSON.parse(localStorage.getItem('bitchord:player') ?? '{}') as { autoplayMode?: string };
    expect(saved.autoplayMode).toBe('balanced');
  });

  it('triggers Adaptive Session Pivot after 2 consecutive early AutoPlay skips', async () => {
    const { usePlayer } = await import('@/state/player');
    const anchor = asEntry(makeTrack('anchor', 'Joji'), 'context', { title: 'Mix', type: 'queue' }, 'anchor');
    const a1 = asEntry(makeTrack('auto_1', 'Skip Band A'), 'autoplay', { title: 'Radio', type: 'radio' }, 'a1');
    const a2 = asEntry(makeTrack('auto_2', 'Skip Band B'), 'autoplay', { title: 'Radio', type: 'radio' }, 'a2');
    const a3 = asEntry(makeTrack('auto_stale', 'Skip Band C'), 'autoplay', { title: 'Radio', type: 'radio' }, 'a3');
    usePlayer.setState({
      queue: [anchor, a1, a2, a3],
      index: 1,
      autoplay: true,
      repeat: 'off',
      status: 'playing',
    });

    // First early skip: moves to auto_2 (index 2), keeps queue intact.
    act(() => {
      usePlayer.getState().next();
    });
    await flushUi();
    expect(usePlayer.getState().index).toBe(2);
    expect(usePlayer.getState().queue.some((e) => e.track.videoId === 'auto_stale')).toBe(true);

    // Ensure status remains playing for the second skip simulation.
    usePlayer.setState({ status: 'playing' });
    fetchRadioMock.mockClear();

    // Second consecutive early skip triggers pivot: drops auto_stale and refills anchored on context track.
    act(() => {
      usePlayer.getState().next();
    });
    await flushUi();

    const state = usePlayer.getState();
    expect(state.queue.some((e) => e.track.videoId === 'auto_stale')).toBe(false);
    expect(fetchRadioMock).toHaveBeenCalled();
    expect(fetchRadioMock.mock.calls[0]?.[0]).toBe('anchor');
  });

  it('resets old session context when starting a new genre manually so Tarot/Jefferson never enter Worship AutoPlay', async () => {
    const { usePlayer } = await import('@/state/player');
    const tarot = makeTrack('tarot_prev', '.Feast', 'Tarot');
    const jefferson = makeTrack('jeff_prev', 'Jefferson', 'Jefferson');
    for (let i = 0; i < 6; i++) {
      tasteStore.recordManualIntent(tarot, 3);
      tasteStore.recordManualIntent(jefferson, 3);
      tasteStore.recordCompletion(tarot, 1, 200);
    }

    fetchRadioMock.mockImplementationOnce(async () => ({
      seedIsVideo: false,
      candidates: [
        { track: makeTrack('w_next_1', 'Bethel Music', 'Raise A Hallelujah'), isVideo: false },
        { track: makeTrack('w_next_2', 'Hillsong Worship', 'What A Beautiful Name'), isVideo: false },
      ],
    }));

    const worship = makeTrack('worship_seed', 'Hillsong UNITED', 'Oceans');
    usePlayer.setState({ autoplay: true, autoplayMode: 'familiar', repeat: 'off' });

    act(() => {
      usePlayer.getState().playTrack(worship, { title: 'Search', type: 'search' });
      usePlayer.getState().refreshAutoplay();
    });
    await flushUi();

    const upcoming = usePlayer.getState().queue.slice(1).map((e) => e.track.videoId);
    expect(upcoming).toContain('w_next_1');
    expect(upcoming).toContain('w_next_2');
    expect(upcoming).not.toContain('tarot_prev');
    expect(upcoming).not.toContain('jeff_prev');
  });

  it('renders personalization dropdown and Reset button in PlaybackSettingsPage, and Opsi A controls in UpNext', async () => {
    const { usePlayer } = await import('@/state/player');
    usePlayer.setState({ autoplayMode: 'familiar', autoplay: true });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <PlaybackSettingsPage />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flushUi();

    expect(host.textContent).toContain('AutoPlay personalization');
    expect(host.textContent).toContain('More familiar');
    expect(host.textContent).toContain('Recommendation memory');

    const selectTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')).find(
      (btn) => btn.textContent?.includes('More familiar'),
    );
    expect(selectTrigger).toBeTruthy();

    await act(async () => {
      selectTrigger!.click();
    });
    await flushUi();

    const modeMenu = document.body.querySelector<HTMLElement>('[role="menu"][aria-label="AutoPlay personalization"]');
    expect(modeMenu).toBeTruthy();
    const balancedOption = Array.from(modeMenu!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
      (el) => el.textContent?.trim() === 'Balanced',
    );
    expect(balancedOption).toBeTruthy();

    await act(async () => {
      balancedOption!.click();
    });
    await flushUi();
    expect(usePlayer.getState().autoplayMode).toBe('balanced');

    // Reset button clears feedback and shows temporary confirmation.
    const resetBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Reset',
    );
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn!.click();
    });
    await flushUi();
    expect(host.textContent).toContain('Cleared');

    // Verify UpNext Opsi A UI: header subtitle + Refresh button + Less like this context item, with clean rows.
    const playing = asEntry(makeTrack('curr', 'LANY'), 'context', { title: 'Mix', type: 'queue' }, 'curr');
    const autoRow = asEntry(makeTrack('auto_x', 'keshi'), 'autoplay', { title: 'Radio', type: 'radio' }, 'auto_x');
    usePlayer.setState({ queue: [playing, autoRow], index: 0, autoplay: true, autoplayMode: 'balanced' });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <UpNext />
        </MemoryRouter>,
      );
    });
    await flushUi();

    expect(host.textContent).toContain('Personalized for your taste · Balanced');
    const refreshBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Refresh AutoPlay recommendations"]');
    expect(refreshBtn).toBeTruthy();

    const rowMenuBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More options for Song auto_x"]');
    expect(rowMenuBtn).toBeTruthy();
    await act(async () => {
      rowMenuBtn!.click();
    });
    await flushUi();

    const rowMenu = document.body.querySelector<HTMLElement>('[role="menu"][aria-label="Song auto_x"]');
    expect(rowMenu).toBeTruthy();
    const lessLikeThisItem = Array.from(rowMenu!.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (el) => el.textContent?.trim() === 'Less like this',
    );
    expect(lessLikeThisItem).toBeTruthy();

    await act(async () => {
      lessLikeThisItem!.click();
    });
    await flushUi();
    expect(tasteStore.getState().tracks.auto_x?.dislikedUntilMs).toBeGreaterThan(Date.now());
  });
});
