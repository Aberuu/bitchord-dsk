// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePlayer } from '@/state/player';
import { Lcd } from './Lcd';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/state/video', () => ({
  useHasVideo: () => false,
  claimVideoSurface: () => () => {},
}));

vi.mock('./useScrubber', () => ({
  useScrubber: () => ({
    bar: { current: null },
    elapsed: { current: null },
    remaining: { current: null },
    dragging: false,
    handlers: {},
  }),
}));

vi.mock('./NerdStats', () => ({
  MixWindowHighlight: () => null,
}));

describe('Lcd error presentation', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    host?.remove();
    root = null;
    host = null;
    usePlayer.setState({ nowPlaying: null, status: 'idle', error: null });
  });

  it('renders error text cleanly with live region, tooltip, and select-none without red background fill', async () => {
    const message = 'Stream blocked (HTTP 403)';
    usePlayer.setState({
      nowPlaying: {
        videoId: 'QNsjgXHPTpg',
        title: 'Pesisir',
        artist: 'Hindia',
        artworkUrl: '',
        durationSec: 266,
        streamInfo: null,
        stream: null,
      },
      status: 'error',
      error: message,
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <Lcd />
        </MemoryRouter>,
      );
    });

    const statusEl = host.querySelector('[role="status"]');
    expect(statusEl).not.toBeNull();
    expect(statusEl?.textContent).toBe(message);
    expect(statusEl?.getAttribute('aria-live')).toBe('polite');
    expect(statusEl?.getAttribute('title')).toBe(message);
    expect(statusEl?.className).toContain('select-none');
    expect(statusEl?.className).toContain('text-key');
    expect(statusEl?.className).not.toContain('bg-key');
    expect(statusEl?.className).not.toContain('bg-red');

    const retrySpy = vi.spyOn(usePlayer.getState(), 'togglePlay').mockImplementation(() => {});
    const retryBtn = host.querySelector('button[aria-label="Retry playback"]') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toBe('Retry');
    await act(async () => {
      retryBtn?.click();
    });
    expect(retrySpy).toHaveBeenCalledTimes(1);
    retrySpy.mockRestore();
  });
});
