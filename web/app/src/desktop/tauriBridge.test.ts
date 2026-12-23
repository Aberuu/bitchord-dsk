import { BridgeCallError } from '@bitchord/shared/bridge';
import { afterEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { createTauriBridge, isTauriDesktop, proxyUrl, shouldProxyUrl } from './tauriBridge';

describe('desktop tauriBridge helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
    invokeMock.mockReset();
  });

  it('identifies YouTube and googlevideo endpoints for proxying', () => {
    expect(shouldProxyUrl('https://music.youtube.com/youtubei/v1/browse')).toBe(true);
    expect(shouldProxyUrl('https://www.youtube.com/youtubei/v1/player')).toBe(true);
    expect(shouldProxyUrl('https://rr3---sn-ab5l6nzy.googlevideo.com/videoplayback?itag=251')).toBe(true);
  });

  it('skips BotGuard jnn endpoints and non-YouTube hosts', () => {
    expect(shouldProxyUrl('https://www.youtube.com/api/jnn/v1/GenerateIT')).toBe(false);
    expect(shouldProxyUrl('https://lrclib.net/api/get')).toBe(false);
    expect(shouldProxyUrl('http://127.0.0.1:42000/local/test')).toBe(false);
    expect(shouldProxyUrl('not-a-valid-url')).toBe(false);
  });

  it('returns raw URL unchanged outside Tauri runtime', () => {
    expect(isTauriDesktop()).toBe(false);
    const url = 'https://music.youtube.com/youtubei/v1/browse';
    expect(proxyUrl(url)).toBe(url);
  });

  it('rejects createTauriBridge().call() with timeout or AbortError when options expire', async () => {
    vi.useFakeTimers();
    invokeMock.mockReturnValue(new Promise(() => {}));
    const bridge = createTauriBridge();

    const timeoutPromise = bridge.call('ping', {}, { timeoutMs: 500 });
    const assertion = expect(timeoutPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof BridgeCallError && err.code === 'timeout',
    );
    await vi.advanceTimersByTimeAsync(500);
    await assertion;

    const controller = new AbortController();
    const abortPromise = bridge.call('ping', {}, { signal: controller.signal });
    controller.abort();
    await expect(abortPromise).rejects.toMatchObject({ name: 'AbortError' });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(bridge.call('ping', {}, { signal: preAborted.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
