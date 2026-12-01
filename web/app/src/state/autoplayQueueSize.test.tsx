// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import PlaybackSettingsPage from '@/pages/PlaybackSettingsPage';
import SettingsPage from '@/pages/SettingsPage';
import type { Candidate } from '@/playback/queue/builder';
import { asEntry } from '@/playback/queue/timeline';
import { UpNext } from '@/shell/UpNext';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTrack(videoId: string, artistName = `Artist ${videoId}`): Track {
  return {
    videoId,
    title: `Song ${videoId}`,
    artists: [{ name: artistName, id: null }],
    album: null,
    durationSec: 210,
    explicit: false,
    thumbnail: null,
    index: null,
    plays: null,
  };
}

const fetchRadioMock = vi.fn(async (_videoId: string, _minCandidates = 0) => {
  const candidates: Candidate[] = Array.from({ length: 55 }, (_, i) => ({
    track: makeTrack(`radio_${i}`, `Unique Artist ${i}`),
    isVideo: false,
  }));
  return { candidates, seedIsVideo: false };
});

vi.mock('@/data/music/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/data/music/api')>();
  return {
    ...actual,
    fetchRadio: (videoId: string, minCandidates?: number) => fetchRadioMock(videoId, minCandidates),
  };
});

async function flushUi() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
}

describe('AutoPlay queue size configuration', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    queryClient.clear();
    fetchRadioMock.mockClear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    act(() => root.unmount());
    host.remove();
    const { usePlayer, DEFAULT_AUTOPLAY_QUEUE_SIZE } = await import('@/state/player');
    usePlayer.setState({
      queue: [],
      index: -1,
      autoplay: true,
      repeat: 'off',
      autoplayQueueSize: DEFAULT_AUTOPLAY_QUEUE_SIZE,
    });
  });

  it('defaults AutoPlay queue size to 20, persists changes, refills upward, and trims downward without dropping user/context rows', async () => {
    const {
      usePlayer,
      DEFAULT_AUTOPLAY_QUEUE_SIZE,
      normalizeAutoplayQueueSize,
    } = await import('@/state/player');

    expect(DEFAULT_AUTOPLAY_QUEUE_SIZE).toBe(20);
    expect(usePlayer.getState().autoplayQueueSize).toBe(20);
    expect(normalizeAutoplayQueueSize(undefined)).toBe(20);
    expect(normalizeAutoplayQueueSize(2)).toBe(5);
    expect(normalizeAutoplayQueueSize(120)).toBe(50);

    // Seed a playing track + 1 user-queued + 1 context-queued track with AutoPlay paused first.
    const current = asEntry(makeTrack('now'), 'context', { title: 'Mix', type: 'queue' }, 'now');
    const userTrack = asEntry(makeTrack('u1'), 'user', { title: 'Mix', type: 'queue' }, 'u1');
    const contextTrack = asEntry(makeTrack('c1'), 'context', { title: 'Album', type: 'album' }, 'c1');
    usePlayer.setState({
      queue: [current, userTrack, contextTrack],
      index: 0,
      autoplay: false,
      repeat: 'off',
    });

    // Enabling AutoPlay fills up to default 20 autoplay tracks ahead.
    act(() => {
      usePlayer.getState().setAutoplay(true);
    });
    await flushUi();

    let state = usePlayer.getState();
    let upcomingAutoplay = state.queue.slice(state.index + 1).filter((e) => e.tier === 'autoplay');
    expect(upcomingAutoplay).toHaveLength(20);
    expect(state.queue[1]!.entryId).toBe('u1');
    expect(state.queue[2]!.entryId).toBe('c1');

    // Raising the setting to 30 immediately fills 30 autoplay tracks and persists in localStorage.
    act(() => {
      usePlayer.getState().setAutoplayQueueSize(30);
    });
    await flushUi();

    state = usePlayer.getState();
    upcomingAutoplay = state.queue.slice(state.index + 1).filter((e) => e.tier === 'autoplay');
    expect(state.autoplayQueueSize).toBe(30);
    expect(upcomingAutoplay).toHaveLength(30);
    const saved = JSON.parse(localStorage.getItem('bitchord:player') ?? '{}') as { autoplayQueueSize?: number };
    expect(saved.autoplayQueueSize).toBe(30);

    // Lowering the setting to 10 trims excess autoplay tracks while preserving user and context rows.
    act(() => {
      usePlayer.getState().setAutoplayQueueSize(10);
    });
    await flushUi();

    state = usePlayer.getState();
    upcomingAutoplay = state.queue.slice(state.index + 1).filter((e) => e.tier === 'autoplay');
    expect(state.autoplayQueueSize).toBe(10);
    expect(upcomingAutoplay).toHaveLength(10);
    expect(state.queue.some((e) => e.entryId === 'u1')).toBe(true);
    expect(state.queue.some((e) => e.entryId === 'c1')).toBe(true);
  });

  it('lets users choose AutoPlay queue size in PlaybackSettingsPage, surfaces it via Settings search, and keeps UpNext header clean', async () => {
    const { usePlayer } = await import('@/state/player');
    usePlayer.setState({ autoplayQueueSize: 20, autoplay: true });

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

    expect(host.textContent).toContain('AutoPlay queue size');
    expect(host.textContent).toContain('20 songs');

    const selectTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')).find(
      (btn) => btn.textContent?.includes('20 songs'),
    );
    expect(selectTrigger).toBeTruthy();

    await act(async () => {
      selectTrigger!.click();
    });
    await flushUi();

    const menu = document.body.querySelector<HTMLElement>('[role="menu"][aria-label="AutoPlay queue size"]');
    expect(menu).toBeTruthy();
    const item25 = Array.from(menu!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
      (el) => el.textContent?.trim() === '25 songs',
    );
    expect(item25).toBeTruthy();

    await act(async () => {
      item25!.click();
    });
    await flushUi();

    expect(usePlayer.getState().autoplayQueueSize).toBe(25);
    expect(host.textContent).toContain('25 songs');

    // Settings hub search for "queue" surfaces Playback.
    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <SettingsPage />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flushUi();

    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'queue');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushUi();
    expect(host.textContent).toContain('Playback');

    // UpNext renders 20 AutoPlay rows cleanly without adding settings pickers to the full-screen panel.
    const playing = asEntry(makeTrack('curr'), 'context', { title: 'Mix', type: 'queue' }, 'curr');
    const twentyAutoplay = Array.from({ length: 20 }, (_, i) =>
      asEntry(makeTrack(`a_${i}`), 'autoplay', { title: 'Radio', type: 'radio' }, `a_${i}`),
    );
    usePlayer.setState({ queue: [playing, ...twentyAutoplay], index: 0, autoplay: true });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <UpNext />
        </MemoryRouter>,
      );
    });
    await flushUi();

    const rows = host.querySelectorAll('li[data-queue-index]');
    expect(rows).toHaveLength(20);
    expect(host.textContent).not.toContain('AutoPlay queue size');
  });
});
