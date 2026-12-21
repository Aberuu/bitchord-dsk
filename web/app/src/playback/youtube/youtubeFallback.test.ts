// @vitest-environment happy-dom
import shaka from 'shaka-player/dist/shaka-player.compiled';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ytAuth from '@/extension/useYtAuth';
import { sanitizePlaybackUri, sanitizeUiErrorMessage } from '../errorSanitizer';
import { botguard } from './botguard';
import * as innertube from './innertube';
import * as resolver from './resolver';
import {
  CLIENT_ATTEMPTS,
  CLIENT_ORDER,
  clientsFor,
  excludeClient,
  onSessionChanged,
  resolvePlayer,
} from './resolver';
import { describePlaybackError, formatPlaybackError, YouTubeEngine } from './engine';

describe('YouTube playback fallback and Shaka critical error recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    onSessionChanged();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('includes mobile and VR fallback clients in the player pool', () => {
    expect(CLIENT_ORDER).toEqual([
      'VISIONOS',
      'ANDROID_VR',
      'IOS',
      'YTMUSIC',
      'WEB',
      'MWEB',
      'ANDROID',
    ]);
    expect(CLIENT_ATTEMPTS).toBeGreaterThanOrEqual(CLIENT_ORDER.length);
  });

  it('resets temporary client exclusions on top-level retry instead of failing immediately', async () => {
    const vid = 'test-vid-reset';
    for (const c of CLIENT_ORDER) {
      excludeClient(vid, c, 'transient 403', false);
    }
    expect(clientsFor(vid, false)).toHaveLength(0);

    const askedClients: string[] = [];
    const fakeYt = {
      session: {
        context: { client: { visitorData: '' } },
        player: { signature_timestamp: 20000 },
      },
      actions: {
        execute: vi.fn(async (_path: string, body: { client: string }) => {
          askedClients.push(body.client);
          return {
            success: true,
            status_code: 200,
            headers: new Headers(),
            data: {
              playabilityStatus: { status: 'OK' },
              streamingData: {
                expiresInSeconds: '21540',
                serverAbrStreamingUrl: 'https://rr1---sn.googlevideo.com/sabr',
                formats: [],
                adaptiveFormats: [
                  {
                    itag: 140,
                    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                    bitrate: 128000,
                    initRange: { start: '0', end: '630' },
                    indexRange: { start: '631', end: '900' },
                    approxDurationMs: '289000',
                    audioQuality: 'AUDIO_QUALITY_MEDIUM',
                    audioSampleRate: '44100',
                    audioChannels: 2,
                    url: 'https://rr1---sn.googlevideo.com/videoplayback',
                  },
                ],
              },
              videoDetails: { videoId: vid, title: 'Tarot', author: '.Feast', lengthSeconds: '289' },
            },
          };
        }),
      },
    } as unknown as Parameters<typeof resolvePlayer>[0];

    const resolved = await resolvePlayer(fakeYt, vid, new Set(), false);
    expect(askedClients.length).toBeGreaterThan(0);
    expect(resolved.client).toBe(askedClients[0]);
  });

  it('triggers mid-stream recovery on non-401/403 CRITICAL Shaka errors', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-recover',
      title: 'Recovered Track',
      author: 'Artist',
      durationSec: 200,
      thumbnails: [],
      client: 'ANDROID_VR',
      format: '140 mp4a 128kbps direct',
      stream: {
        codec: 'AAC',
        itag: '140',
        bitrateKbps: 128,
        sampleRateHz: 44100,
        channels: 2,
        mode: 'direct',
      },
      loudnessDb: null,
    });
    const recoveredSpy = vi.fn();
    engine.onRecovered = recoveredSpy;
    engine.shouldResumeOnRecover = () => true;

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } }).current = {
      videoId: 'vid-recover',
      client: 'VISIONOS',
      signed: false,
      mode: 'direct',
    };

    const criticalTimeout = {
      severity: shaka.util.Error.Severity.CRITICAL,
      code: shaka.util.Error.Code.TIMEOUT,
      data: ['https://rr1---sn.googlevideo.com/videoplayback'],
    } as unknown as shaka.util.Error;

    (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError(criticalTimeout);
    await Promise.resolve();
    await Promise.resolve();

    expect(loadSpy).toHaveBeenCalledWith('vid-recover', { startSec: 0, autoplay: true, preferSabr: false });
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
    expect(recoveredSpy.mock.calls[0]![0].client).toBe('ANDROID_VR');
  });

  it('switches mid-stream direct 403 errors to SABR without excluding the client', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-403',
      title: 'Pesisir',
      author: 'Hindia',
      durationSec: 266,
      thumbnails: [],
      client: 'VISIONOS',
      format: '251 opus 140kbps SABR',
      stream: {
        codec: 'Opus',
        itag: '251',
        bitrateKbps: 140,
        sampleRateHz: 48000,
        channels: 2,
        mode: 'SABR',
      },
      loudnessDb: null,
    });
    const recoveredSpy = vi.fn();
    engine.onRecovered = recoveredSpy;
    engine.shouldResumeOnRecover = () => true;

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } }).current = {
      videoId: 'vid-403',
      client: 'VISIONOS',
      signed: false,
      mode: 'direct',
    };

    const refusalError = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.BAD_HTTP_STATUS,
      'http://127.0.0.1:54321/abcdef0123456789abcdef0123456789/proxy?url=https%3A%2F%2Frr5---sn.googlevideo.com%2Fvideoplayback%3Fc%3DVISIONOS%26sig%3DTOPSECRET',
      403,
    );

    (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError(refusalError);
    await Promise.resolve();
    await Promise.resolve();

    expect(loadSpy).toHaveBeenCalledWith('vid-403', { startSec: 0, autoplay: true, preferSabr: true });
    expect(clientsFor('vid-403', false)).toContain('VISIONOS');
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
    expect(recoveredSpy.mock.calls[0]![0].stream.mode).toBe('SABR');
  });

  it('retries SABR on the same response when direct playback hits HTTP 403', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const engineAny = engine as unknown as {
      startStream: (
        player: shaka.Player,
        resolved: resolver.ResolvedPlayer,
        startSec: number,
        autoplay: boolean,
        generation: number,
        preferSabr?: boolean,
      ) => Promise<{ stream: { mode: 'direct' | 'SABR' } }>;
      directManifest: ReturnType<typeof vi.fn>;
      sabrManifest: ReturnType<typeof vi.fn>;
      selectAudio: ReturnType<typeof vi.fn>;
      firstAudio: ReturnType<typeof vi.fn>;
    };

    const fakePlayer = {
      unload: vi.fn(async () => {}),
      load: vi
        .fn()
        .mockRejectedValueOnce(
          new shaka.util.Error(
            shaka.util.Error.Severity.CRITICAL,
            shaka.util.Error.Category.NETWORK,
            shaka.util.Error.Code.BAD_HTTP_STATUS,
            'http://127.0.0.1:54321/secret/proxy?url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback%3Fc%3DVISIONOS',
            403,
          ),
        )
        .mockResolvedValueOnce(undefined),
      seekRange: () => ({ start: 0, end: 266 }),
    } as unknown as shaka.Player;

    engineAny.directManifest = vi.fn(async () => '<MPD />');
    engineAny.sabrManifest = vi.fn(async () => '<MPD />');
    engineAny.selectAudio = vi.fn(() => ({
      label: '251 opus 140kbps',
      stats: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2 },
    }));
    engineAny.firstAudio = vi.fn(async () => {});

    const resolved = {
      videoId: 'vid-direct-403',
      client: 'VISIONOS',
      signed: false,
      yt: {} as resolver.ResolvedPlayer['yt'],
      info: {
        basic_info: { title: 'Pesisir', author: 'Hindia', duration: 266, thumbnail: [] },
        streaming_data: {
          server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
          adaptive_formats: [{ has_audio: true, has_video: false, url: 'https://rr1.googlevideo.com/videoplayback' }],
        },
        player_config: null,
      },
    } as unknown as resolver.ResolvedPlayer;

    const loaded = await engineAny.startStream(fakePlayer, resolved, 0, false, 0);
    expect(engineAny.directManifest).toHaveBeenCalledTimes(1);
    expect(engineAny.sabrManifest).toHaveBeenCalledTimes(1);
    expect(loaded.stream.mode).toBe('SABR');
  });

  it('uses SABR immediately for a WebPO client when no PO token is minted', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    vi.spyOn(botguard, 'mint').mockResolvedValue(undefined);

    const engineAny = engine as unknown as {
      startStream: (
        player: shaka.Player,
        resolved: resolver.ResolvedPlayer,
        startSec: number,
        autoplay: boolean,
        generation: number,
      ) => Promise<{ stream: { mode: 'direct' | 'SABR' } }>;
      directManifest: ReturnType<typeof vi.fn>;
      sabrManifest: ReturnType<typeof vi.fn>;
      selectAudio: ReturnType<typeof vi.fn>;
      firstAudio: ReturnType<typeof vi.fn>;
    };

    const fakePlayer = {
      unload: vi.fn(async () => {}),
      load: vi.fn(async () => {}),
      seekRange: () => ({ start: 0, end: 266 }),
    } as unknown as shaka.Player;

    engineAny.directManifest = vi.fn(async () => '<MPD />');
    engineAny.sabrManifest = vi.fn(async () => '<MPD />');
    engineAny.selectAudio = vi.fn(() => ({
      label: '251 opus 140kbps',
      stats: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2 },
    }));
    engineAny.firstAudio = vi.fn(async () => {});

    const resolved = {
      videoId: 'vid-webpo-nopot',
      client: 'YTMUSIC',
      signed: false,
      yt: {} as resolver.ResolvedPlayer['yt'],
      info: {
        basic_info: { title: 'Pesisir', author: 'Hindia', duration: 266, thumbnail: [] },
        streaming_data: {
          server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
          adaptive_formats: [{ has_audio: true, has_video: false, url: 'https://rr1.googlevideo.com/videoplayback' }],
        },
        player_config: null,
      },
    } as unknown as resolver.ResolvedPlayer;

    const loaded = await engineAny.startStream(fakePlayer, resolved, 0, false, 0);
    expect(engineAny.directManifest).not.toHaveBeenCalled();
    expect(engineAny.sabrManifest).toHaveBeenCalledTimes(1);
    expect(loaded.stream.mode).toBe('SABR');
  });

  it('walks multiple signed-in clients instead of stopping after the first 403', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    vi.spyOn(ytAuth, 'ytAuthSnapshot').mockReturnValue({ signedIn: true } as ReturnType<typeof ytAuth.ytAuthSnapshot>);
    vi.spyOn(botguard, 'init').mockResolvedValue();
    const anonYt = { tag: 'anon' } as unknown as resolver.ResolvedPlayer['yt'];
    const signedYt = { tag: 'signed' } as unknown as resolver.ResolvedPlayer['yt'];
    vi.spyOn(innertube, 'getInnertube').mockResolvedValue(anonYt);
    vi.spyOn(innertube, 'getSignedInnertube').mockResolvedValue(signedYt);

    const engineAny = engine as unknown as {
      ensurePlayer: ReturnType<typeof vi.fn>;
      startStream: ReturnType<typeof vi.fn>;
    };
    engineAny.ensurePlayer = vi.fn(async () => ({}) as shaka.Player);

    const signedAttempts: string[] = [];
    vi.spyOn(resolver, 'resolvePlayer').mockImplementation(async (_yt, vid, skip, signed) => {
      if (!signed) {
        return { videoId: vid, client: 'VISIONOS', signed: false, yt: anonYt, info: {} } as unknown as resolver.ResolvedPlayer;
      }
      const next = (['YTMUSIC', 'WEB'] as const).find((c) => !skip?.has(c));
      if (!next) throw new Error('No YouTube client would play this track');
      signedAttempts.push(next);
      return { videoId: vid, client: next, signed: true, yt: signedYt, info: {} } as unknown as resolver.ResolvedPlayer;
    });

    const refusal = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.BAD_HTTP_STATUS,
      'http://127.0.0.1:54321/secrettoken/proxy?url=https%3A%2F%2Frr5.googlevideo.com%2Fvideoplayback%3Fc%3DWEB_REMIX',
      403,
    );
    engineAny.startStream = vi.fn(async (_player, resolved: resolver.ResolvedPlayer) => {
      if (!resolved.signed || resolved.client === 'YTMUSIC') throw refusal;
      return {
        videoId: resolved.videoId,
        title: 'Pesisir',
        author: 'Hindia',
        durationSec: 266,
        thumbnails: [],
        client: resolved.client,
        format: '251 opus 140kbps SABR',
        stream: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2, mode: 'SABR' },
        loudnessDb: null,
      };
    });

    const loaded = await engine.load('vid-signed-loop', { autoplay: false });
    expect(signedAttempts).toEqual(['YTMUSIC', 'WEB']);
    expect(loaded.client).toBe('WEB');
  });

  it('never leaks loopback URLs, proxy tokens, or query secrets in logs or UI errors', () => {
    const rawUri =
      'http://127.0.0.1:54321/abcdef0123456789abcdef0123456789/proxy?url=' +
      encodeURIComponent(
        'https://rr5---sn.googlevideo.com/videoplayback?c=WEB_REMIX&sig=SIGSECRET&pot=POTSECRET&lsig=LSIGSECRET',
      );
    const shaka403 = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.BAD_HTTP_STATUS,
      rawUri,
      403,
    );

    expect(sanitizePlaybackUri(rawUri)).toBe('c=WEB_REMIX host=rr5---sn.googlevideo.com');
    const logLine = describePlaybackError(shaka403);
    expect(logLine).toBe('Shaka 1001 HTTP 403 [c=WEB_REMIX host=rr5---sn.googlevideo.com]');
    expect(logLine).not.toContain('127.0.0.1');
    expect(logLine).not.toContain('abcdef0123456789');
    expect(logLine).not.toContain('SIGSECRET');
    expect(logLine).not.toContain('POTSECRET');

    const uiLine = formatPlaybackError(shaka403);
    expect(uiLine).toBe('Stream blocked (HTTP 403)');
    expect(sanitizeUiErrorMessage(`Shaka 1001 HTTP 403 ${rawUri}`)).toBe('Stream blocked (HTTP 403)');
    expect(sanitizeUiErrorMessage(`failed fetching ${rawUri}`)).toBe('Could not play this track');
  });

  it('distinguishes HTTP_ERROR causes for player UI diagnostics', () => {
    const serverErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Server streaming error',
    );
    const emptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );
    const abortedErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'UMP stream processing was aborted but did not produce a result.',
    );
    const netErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'http://127.0.0.1:54321/token/proxy?url=https%3A%2F%2Frr1.googlevideo.com',
      new TypeError('Failed to fetch'),
    );

    expect(formatPlaybackError(serverErr)).toBe('Stream verification failed');
    expect(formatPlaybackError(emptyErr)).toBe('Empty stream response');
    expect(formatPlaybackError(abortedErr)).toBe('Stream interrupted');
    expect(formatPlaybackError(netErr)).toBe('Stream connection failed');
  });

  it('recovers mid-stream on RECOVERABLE Server streaming error refusals', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-sabr-refusal',
      title: 'Recovered Track',
      author: 'Artist',
      durationSec: 200,
      thumbnails: [],
      client: 'VISIONOS',
      format: '140 mp4a 128kbps direct',
      stream: {
        codec: 'AAC',
        itag: '140',
        bitrateKbps: 128,
        sampleRateHz: 44100,
        channels: 2,
        mode: 'direct',
      },
      loudnessDb: null,
    });
    const recoveredSpy = vi.fn();
    engine.onRecovered = recoveredSpy;
    engine.shouldResumeOnRecover = () => true;

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } }).current = {
      videoId: 'vid-sabr-refusal',
      client: 'YTMUSIC',
      signed: true,
      mode: 'SABR',
    };

    const recoverableRefusal = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Server streaming error',
    );

    (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError(recoverableRefusal);
    await Promise.resolve();
    await Promise.resolve();

    expect(loadSpy).toHaveBeenCalledWith('vid-sabr-refusal', { startSec: 0, autoplay: true, preferSabr: false });
    expect(clientsFor('vid-sabr-refusal', true)).not.toContain('YTMUSIC');
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
    expect(recoveredSpy.mock.calls[0]![0].client).toBe('VISIONOS');
  });
});
