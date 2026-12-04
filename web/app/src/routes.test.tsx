// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routes } from '@/routes';
import { hydratePlaybackSessionFromStorage, usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Startup Home route & last played track restoration', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useUi.setState({ backgroundStyle: 'gradient' });
    usePlayer.setState({
      queue: [],
      index: -1,
      nowPlaying: null,
      status: 'idle',
      nativeActive: false,
      nativePlayhead: null,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    useUi.setState({ backgroundStyle: 'gradient' });
    usePlayer.setState({
      queue: [],
      index: -1,
      nowPlaying: null,
      status: 'idle',
      nativeActive: false,
      nativePlayhead: null,
    });
  });

  it('always opens /home on reopen even if last-route stored /settings, while keeping last played track', async () => {
    localStorage.setItem('bitchord:last-route', '/settings');
    localStorage.setItem(
      'bitchord:playback-session',
      JSON.stringify({
        queue: [
          {
            entryId: 'e-home-1',
            tier: 'user',
            source: { title: 'Album', type: 'album', id: 'alb-home' },
            track: {
              videoId: 'vid-last-home',
              title: 'Saved Song Before Close',
              artists: [{ name: 'Artist H', id: null }],
              album: { name: 'Album H', id: null },
              durationSec: 210,
              explicit: false,
              thumbnail: null,
              index: 0,
              plays: null,
            },
          },
        ],
        index: 0,
        nowPlaying: {
          videoId: 'vid-last-home',
          title: 'Saved Song Before Close',
          artist: 'Artist H',
          artworkUrl: null,
          durationSec: 210,
          streamInfo: '251 opus',
          stream: null,
        },
        positionSec: 42,
        shuffle: false,
        repeat: 'off',
        savedAtMs: Date.now(),
      }),
    );

    expect(hydratePlaybackSessionFromStorage()).toBe(true);
    expect(usePlayer.getState().nowPlaying?.videoId).toBe('vid-last-home');
    expect(usePlayer.getState().status).toBe('paused');

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(routes, { initialEntries: ['/'] });

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    expect(router.state.location.pathname).toBe('/home');
    expect(localStorage.getItem('bitchord:last-route')).toBeNull();
    expect(host.querySelector('[data-page-backdrop="true"]')?.className).toContain('inset-0');
    expect(host.querySelector('[data-background-style]')?.getAttribute('data-background-style')).toBe('gradient');
    expect(host.querySelector('[data-background-gradient-fallback="true"]')?.className).toContain('inset-0');
    expect(host.querySelector('[data-sidebar-ambient="true"]')).toBeNull();
    expect(host.querySelector('nav#main-sidebar')?.className).toContain('glass-sidebar');

    act(() => {
      usePlayer.setState((s) => ({
        nowPlaying: s.nowPlaying
          ? { ...s.nowPlaying, artworkUrl: 'https://lh3.googleusercontent.com/cover=w60-h60-l90-rj' }
          : null,
      }));
    });
    const ambientWrap = host.querySelector<HTMLElement>('[data-sidebar-ambient="true"]');
    const ambientImg = ambientWrap?.querySelector<HTMLImageElement>('img');
    expect(ambientWrap?.className).toContain('inset-0');
    expect(host.querySelector('[data-background-gradient-fallback="true"]')).toBeNull();
    expect(ambientImg?.getAttribute('src')).toBe('https://lh3.googleusercontent.com/cover=w120-h120-l90-rj');

    act(() => {
      useUi.getState().setBackgroundStyle('sidebar');
    });
    expect(host.querySelector('[data-background-style]')?.getAttribute('data-background-style')).toBe('sidebar');
    expect(host.querySelector('[data-sidebar-ambient="true"]')?.className).toContain(
      'w-[calc(var(--web-navigation-width)+96px)]',
    );
    expect(localStorage.getItem('bitchord:background-style')).toBe('sidebar');

    act(() => {
      usePlayer.setState((s) => ({
        nowPlaying: s.nowPlaying ? { ...s.nowPlaying, artworkUrl: null } : null,
      }));
    });
    expect(host.querySelector('[data-background-gradient-fallback="true"]')).toBeNull();
  });
});
