// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPlaybackLogForCopy, useTrackLog } from '@/playback/trackLog';
import { usePlayer } from '@/state/player';
import SettingsPage from './SettingsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/extension/useYtAuth', () => ({
  useYtAuth: () => ({ state: 'ready', auth: { active: null, accounts: [] } }),
}));

vi.mock('@/party/useParty', () => ({
  useParty: () => ({ code: null }),
}));

vi.mock('@/desktop/useAudioPipeline', () => ({
  useAudioPipeline: () => ({ shortSubtitle: '48 kHz' }),
}));

describe('Settings Copy playback log', () => {
  let host: HTMLDivElement;
  let root: Root;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    useTrackLog.getState().clear();
    usePlayer.setState({
      nowPlaying: {
        videoId: 'vid-err',
        title: 'Test Song',
        artist: 'Artist',
        artworkUrl: null,
        durationSec: 200,
        streamInfo: null,
        stream: null,
      },
      status: 'error',
      error: 'Stream verification failed',
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useTrackLog.getState().clear();
    vi.restoreAllMocks();
  });

  it('formats and redacts loopback URLs and tokens and caps exported lines', () => {
    const raw = Array.from({ length: 220 }, (_, i) => ({
      id: i,
      t: i * 100,
      level: i === 219 ? ('error' as const) : ('info' as const),
      about: 'vid-err',
      message:
        i === 219
          ? 'failed http://127.0.0.1:54321/secrettoken/proxy?url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback%3Fsig%3DSIG'
          : `line-${i}`,
    }));

    const out = formatPlaybackLogForCopy(raw, {
      version: '1.80.1',
      ytSignedIn: false,
      trackId: 'vid-err',
      status: 'error',
      error: 'http://127.0.0.1:54321/secret/proxy?url=foo',
    });

    expect(out).toContain('BitChord v1.80.1 | YT signed in: no | Status: error | Track: vid-err | Error: [local-stream]');
    expect(out).not.toMatch(/\bline-19\b/);
    expect(out).toMatch(/\bline-20\b/);
    expect(out).not.toContain('127.0.0.1');
    expect(out).not.toContain('secrettoken');
    expect(out).not.toContain('SIG');
    expect(out).toContain('[local-stream]');
  });

  it('copies playback diagnostics when clicking Copy playback log in Settings', async () => {
    useTrackLog.setState({
      lines: [
        {
          id: 1,
          t: 1200,
          level: 'warn',
          about: 'vid-err',
          message: 'BotGuard Create direct fetch failed (TypeError: Failed to fetch)',
        },
      ],
    });

    act(() => {
      root.render(
        <MemoryRouter initialEntries={['/settings']}>
          <SettingsPage />
        </MemoryRouter>,
      );
    });

    const btn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy playback log'),
    )!;
    expect(btn).toBeTruthy();

    await act(async () => {
      btn.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).toContain('Status: error');
    expect(copied).toContain('Error: Stream verification failed');
    expect(copied).toContain('BotGuard Create direct fetch failed');
    expect(btn.textContent).toContain('Copied');
  });
});
