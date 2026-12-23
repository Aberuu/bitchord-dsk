// @vitest-environment happy-dom
import { SabrStreamingAdapter } from 'googlevideo/sabr-streaming-adapter';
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
import { describePlaybackError, formatPlaybackError, sabrClientInfo, YouTubeEngine } from './engine';
import { resolveUpstreamResponseUri, ShakaPlayerAdapter } from './ShakaPlayerAdapter';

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

    expect(loadSpy).toHaveBeenCalledWith('vid-recover', { startSec: 0, autoplay: true, preferSabr: true });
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

    const loaded = await engineAny.startStream(fakePlayer, resolved, 0, false, 0, false);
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

    expect(loadSpy).toHaveBeenCalledWith('vid-sabr-refusal', { startSec: 0, autoplay: true, preferSabr: true });
    expect(clientsFor('vid-sabr-refusal', true)).not.toContain('YTMUSIC');
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
    expect(recoveredSpy.mock.calls[0]![0].client).toBe('VISIONOS');
  });

  it('preserves upstream googlevideo URI through loopback proxy so SABR responseFilter executes', async () => {
    const upstream = 'https://rr2---sn.googlevideo.com/videoplayback?expire=123&sabr=1&rn=0';
    const proxied = `http://127.0.0.1:54321/token/proxy?url=${encodeURIComponent(upstream)}`;
    expect(resolveUpstreamResponseUri(upstream, proxied)).toBe(upstream);
    expect(resolveUpstreamResponseUri(upstream, 'http://127.0.0.1:54321/token/proxy')).toBe(upstream);
    expect(resolveUpstreamResponseUri(upstream, undefined)).toBe(upstream);
    expect(resolveUpstreamResponseUri(upstream, 'https://rr3---sn.googlevideo.com/videoplayback?sabr=1')).toBe(
      'https://rr3---sn.googlevideo.com/videoplayback?sabr=1',
    );

    const adapter = new ShakaPlayerAdapter();
    let capturedResponseFilter:
      | ((type: shaka.net.NetworkingEngine.RequestType, response: shaka.extern.Response, context?: shaka.extern.RequestContext) => Promise<void>)
      | undefined;
    const fakePlayer = {
      getNetworkingEngine: () => ({
        registerRequestFilter: vi.fn(),
        unregisterRequestFilter: vi.fn(),
        registerResponseFilter: vi.fn((fn) => {
          capturedResponseFilter = fn;
        }),
        unregisterResponseFilter: vi.fn(),
        request: vi.fn(),
      }),
      getConfiguration: () => ({ streaming: { retryParameters: {} } }),
    } as unknown as shaka.Player;
    const reqMeta = {
      getRequestMetadata: vi.fn(() => undefined),
    };
    const fakeHttp = vi.spyOn(shaka.net.HttpFetchPlugin, 'isSupported').mockReturnValue(true);
    adapter.initialize(fakePlayer, reqMeta as never, undefined as never);
    const interceptor = vi.fn(async () => undefined);
    adapter.registerResponseInterceptor(interceptor);

    const shakaResp = adapter.createShakaResponse({
      uri: upstream,
      request: { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      requestType: shaka.net.NetworkingEngine.RequestType.SEGMENT,
      response: {
        status: 200,
        url: proxied,
        headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
      } as Response,
      arrayBuffer: new ArrayBuffer(0),
    });
    expect(shakaResp.uri).toBe(upstream);
    await capturedResponseFilter?.(shaka.net.NetworkingEngine.RequestType.SEGMENT, shakaResp);
    expect(interceptor).toHaveBeenCalledTimes(1);

    adapter.dispose();
    fakeHttp.mockRestore();
  });

  it('allows empty UMP response for reloadPlaybackContext and preserves CRITICAL 403 errors', async () => {
    const adapter = new ShakaPlayerAdapter();
    const upstream = 'https://rr2---sn.googlevideo.com/videoplayback?expire=123&sabr=1&rn=1';
    const metaReload = {
      isSABR: true,
      streamInfo: { reloadPlaybackContext: { token: 'abc' } },
    };
    const fakeRes = await (
      adapter as unknown as {
        handleUmpResponse: (
          response: Response,
          requestMetadata: unknown,
          uri: string,
          request: shaka.extern.Request,
          requestType: shaka.net.NetworkingEngine.RequestType,
          progressUpdated: () => void,
          abortController: AbortController,
          minBytes: number,
        ) => Promise<shaka.extern.Response>;
      }
    ).handleUmpResponse(
      {
        status: 200,
        ok: true,
        url: `http://127.0.0.1:54321/tok/proxy?url=${encodeURIComponent(upstream)}`,
        headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
        body: null,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response,
      metaReload,
      upstream,
      { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      shaka.net.NetworkingEngine.RequestType.SEGMENT,
      () => {},
      new AbortController(),
      0,
    );
    expect(fakeRes.status).toBe(200);
    expect(fakeRes.uri).toBe(upstream);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      status: 403,
      ok: false,
      url: `http://127.0.0.1:54321/tok/proxy?url=${encodeURIComponent(upstream)}`,
      headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Response);

    const reqPromise = (
      adapter as unknown as {
        request: (
          uri: string,
          request: shaka.extern.Request,
          requestType: shaka.net.NetworkingEngine.RequestType,
          init: RequestInit,
          abortController: AbortController,
          abortStatus: { canceled: boolean; timedOut: boolean },
          progressUpdated: () => void,
          headersReceived: () => void,
          minBytes: number,
        ) => Promise<shaka.extern.Response>;
      }
    ).request(
      upstream,
      { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      shaka.net.NetworkingEngine.RequestType.SEGMENT,
      { method: 'POST' },
      new AbortController(),
      { canceled: false, timedOut: false },
      () => {},
      () => {},
      0,
    );

    await expect(reqPromise).rejects.toMatchObject({
      severity: shaka.util.Error.Severity.CRITICAL,
      code: shaka.util.Error.Code.BAD_HTTP_STATUS,
      data: expect.arrayContaining([403]),
    });
    fetchSpy.mockRestore();
  });

  it('isolates dual-deck ShakaPlayerAdapter scheme routing when disposing the second deck', () => {
    const unregisterSpy = vi.spyOn(shaka.net.NetworkingEngine, 'unregisterScheme');
    const isSupportedSpy = vi.spyOn(shaka.net.HttpFetchPlugin, 'isSupported').mockReturnValue(true);
    const makeFakePlayer = () =>
      ({
        getNetworkingEngine: () => ({
          registerRequestFilter: vi.fn(),
          unregisterRequestFilter: vi.fn(),
          registerResponseFilter: vi.fn(),
          unregisterResponseFilter: vi.fn(),
        }),
      }) as unknown as shaka.Player;

    const deckA = new ShakaPlayerAdapter();
    const deckB = new ShakaPlayerAdapter();
    deckA.initialize(makeFakePlayer(), { getRequestMetadata: () => undefined } as never, undefined as never);
    deckB.initialize(makeFakePlayer(), { getRequestMetadata: () => undefined } as never, undefined as never);

    const uriA = 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1&rn=10';
    (deckA as unknown as { ownedUris: Set<string> }).ownedUris.add(uriA);

    deckB.dispose();
    expect(unregisterSpy).not.toHaveBeenCalled();
    expect(deckA.ownsRequestUri(uriA)).toBe(true);
    expect(deckA.ownsRequestUri('https://cdn.example.com/addon.flac')).toBe(false);

    deckA.dispose();
    expect(unregisterSpy).not.toHaveBeenCalled();
    isSupportedSpy.mockRestore();
  });

  it('maps SABR clientInfo to the resolved client and defaults to SABR-first with direct fallback', async () => {
    const fakeYt = {
      session: {
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20260623.01.00',
            osName: 'Windows',
            osVersion: '10.0',
          },
        },
      },
    } as unknown as resolver.ResolvedPlayer['yt'];

    expect(sabrClientInfo('VISIONOS', fakeYt).clientName).toBe(101);
    expect(sabrClientInfo('ANDROID_VR', fakeYt).clientName).toBe(28);
    expect(sabrClientInfo('IOS', fakeYt).clientName).toBe(5);
    expect(sabrClientInfo('YTMUSIC', fakeYt).clientName).toBe(67);
    expect(sabrClientInfo('ANDROID', fakeYt).clientName).toBe(3);
    expect(sabrClientInfo('MWEB', fakeYt).clientName).toBe(2);
    expect(sabrClientInfo('WEB', fakeYt).clientName).toBe(1);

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
      direct: resolver.ResolvedPlayer | null;
    };

    const fakePlayer = {
      unload: vi.fn(async () => {}),
      load: vi
        .fn()
        .mockRejectedValueOnce(new Error('SABR failed'))
        .mockResolvedValueOnce(undefined),
      seekRange: () => ({ start: 0, end: 240 }),
    } as unknown as shaka.Player;

    engineAny.directManifest = vi.fn(async () => '<MPD />');
    engineAny.sabrManifest = vi.fn(async () => '<MPD />');
    engineAny.selectAudio = vi.fn(() => ({
      label: '140 mp4a 128kbps',
      stats: { codec: 'AAC', itag: '140', bitrateKbps: 128, sampleRateHz: 44100, channels: 2 },
    }));
    engineAny.firstAudio = vi.fn(async () => {});

    const resolved = {
      videoId: 'vid-sabr-first',
      client: 'VISIONOS',
      signed: false,
      yt: fakeYt,
      info: {
        basic_info: { title: 'Janji Palsu', author: 'Hindia', duration: 240, thumbnail: [] },
        streaming_data: {
          server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
          adaptive_formats: [
            { has_audio: true, has_video: false, url: 'https://rr1.googlevideo.com/videoplayback' },
            { has_audio: false, has_video: true, url: 'https://rr1.googlevideo.com/videoplayback?v=1' },
          ],
        },
        player_config: null,
      },
    } as unknown as resolver.ResolvedPlayer;

    const loaded = await engineAny.startStream(fakePlayer, resolved, 0, false, 0);
    expect(engineAny.sabrManifest).toHaveBeenCalledTimes(1);
    expect(engineAny.directManifest).toHaveBeenCalledTimes(1);
    expect(loaded.stream.mode).toBe('direct');
    expect(engineAny.direct).toBe(resolved);
  });

  it('attaches WebPO onMintPoToken for VISIONOS SABR but not native ANDROID_VR, IOS, or ANDROID', async () => {
    const onMintSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'onMintPoToken');
    const onReloadSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'onReloadPlayerResponse');
    const attachSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'attach').mockImplementation(() => {});
    const setUrlSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'setStreamingURL').mockImplementation(() => {});
    const setCfgSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'setUstreamerConfig').mockImplementation(() => {});
    const setFmtsSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'setServerAbrFormats').mockImplementation(() => {});
    vi.spyOn(botguard, 'coldStartToken').mockResolvedValue('cold-token');

    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const sabrManifest = (
      engine as unknown as {
        sabrManifest: (player: shaka.Player, resolved: resolver.ResolvedPlayer) => Promise<string>;
      }
    ).sabrManifest.bind(engine);

    const makeResolved = (client: resolver.PlayerClientName) =>
      ({
        videoId: `vid-${client}`,
        client,
        signed: false,
        yt: {
          session: {
            context: {
              client: {
                clientName: 'WEB',
                clientVersion: '2.20260623.01.00',
                osName: 'Windows',
                osVersion: '10.0',
              },
            },
            player: { decipher: vi.fn(async (url: string) => url) },
          },
        },
        info: {
          streaming_data: {
            server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
            adaptive_formats: [],
          },
          player_config: {
            media_common_config: {
              media_ustreamer_request_config: {
                video_playback_ustreamer_config: 'cfg',
              },
            },
          },
          toDash: vi.fn(async () => '<MPD />'),
        },
      }) as unknown as resolver.ResolvedPlayer;

    for (const [client, expectsWebPo] of [
      ['VISIONOS', true],
      ['ANDROID_VR', false],
      ['IOS', false],
      ['ANDROID', false],
    ] as const) {
      onMintSpy.mockClear();
      await sabrManifest({} as shaka.Player, makeResolved(client));
      expect(onMintSpy).toHaveBeenCalledTimes(expectsWebPo ? 1 : 0);
    }

    onReloadSpy.mockRestore();
    attachSpy.mockRestore();
    setUrlSpy.mockRestore();
    setCfgSpy.mockRestore();
    setFmtsSpy.mockRestore();
  });

  it('aborts pending ShakaPlayerAdapter request and response interceptors immediately on dispose', async () => {
    const adapter = new ShakaPlayerAdapter();
    const isSupportedSpy = vi.spyOn(shaka.net.HttpFetchPlugin, 'isSupported').mockReturnValue(true);
    let capturedReqFilter:
      | ((type: shaka.net.NetworkingEngine.RequestType, req: shaka.extern.Request) => Promise<void>)
      | undefined;
    let capturedRespFilter:
      | ((type: shaka.net.NetworkingEngine.RequestType, resp: shaka.extern.Response) => Promise<void>)
      | undefined;

    const fakePlayer = {
      getNetworkingEngine: () => ({
        registerRequestFilter: vi.fn((fn) => {
          capturedReqFilter = fn;
        }),
        unregisterRequestFilter: vi.fn(),
        registerResponseFilter: vi.fn((fn) => {
          capturedRespFilter = fn;
        }),
        unregisterResponseFilter: vi.fn(),
      }),
    } as unknown as shaka.Player;

    adapter.initialize(fakePlayer, { getRequestMetadata: () => undefined } as never, undefined as never);
    const neverResolving = () => new Promise<undefined>(() => {});
    adapter.registerRequestInterceptor(neverResolving);
    adapter.registerResponseInterceptor(neverResolving);

    const gvUri = 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1&rn=0';
    const reqPending = capturedReqFilter!(shaka.net.NetworkingEngine.RequestType.SEGMENT, {
      uris: [gvUri],
      method: 'POST',
      headers: {},
    } as unknown as shaka.extern.Request);
    const respPending = capturedRespFilter!(shaka.net.NetworkingEngine.RequestType.SEGMENT, {
      uri: gvUri,
      originalUri: gvUri,
      originalRequest: { uris: [gvUri], method: 'POST', headers: {} },
      headers: {},
      data: new ArrayBuffer(0),
    } as unknown as shaka.extern.Response);

    adapter.dispose();

    await expect(reqPending).rejects.toMatchObject({
      code: shaka.util.Error.Code.OPERATION_ABORTED,
    });
    await expect(respPending).rejects.toMatchObject({
      code: shaka.util.Error.Code.OPERATION_ABORTED,
    });
    isSupportedSpy.mockRestore();
  });

  it('ignores empty UMP pacing responses while buffered ahead and escalates after 3 starved errors', async () => {
    const audio = new Audio();
    Object.defineProperty(audio, 'currentTime', { value: 10, writable: true, configurable: true });
    let bufferedEnd = 20;
    Object.defineProperty(audio, 'buffered', {
      configurable: true,
      get: () => ({
        length: 1,
        start: () => 0,
        end: () => bufferedEnd,
      }),
    });

    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-empty-ump',
      title: 'Janji Palsu',
      author: 'Hindia',
      durationSec: 240,
      thumbnails: [],
      client: 'ANDROID_VR',
      format: '251 opus 140kbps SABR',
      stream: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2, mode: 'SABR' },
      loudnessDb: null,
    });
    const recoveredSpy = vi.fn();
    engine.onRecovered = recoveredSpy;
    engine.shouldResumeOnRecover = () => true;

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } }).current = {
      videoId: 'vid-empty-ump',
      client: 'VISIONOS',
      signed: false,
      mode: 'SABR',
    };

    const emptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );
    const criticalEmptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );

    const onShakaError = (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError.bind(engine);
    // With 10s buffered ahead, empty UMP responses (even CRITICAL-promoted) are pacing and must not exclude the client.
    onShakaError(emptyErr);
    onShakaError(criticalEmptyErr);
    onShakaError(criticalEmptyErr);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(clientsFor('vid-empty-ump', false)).toContain('VISIONOS');

    // When starved (< 2s buffered ahead), escalate after the 3rd consecutive empty UMP error.
    bufferedEnd = 10.5;
    onShakaError(emptyErr);
    onShakaError(criticalEmptyErr);
    expect(loadSpy).not.toHaveBeenCalled();

    onShakaError(criticalEmptyErr);
    await Promise.resolve();
    await Promise.resolve();
    expect(loadSpy).toHaveBeenCalledWith('vid-empty-ump', { startSec: 10, autoplay: true, preferSabr: true });
    expect(clientsFor('vid-empty-ump', false)).not.toContain('VISIONOS');
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates concurrent dual-deck ShakaPlayerAdapter routing when both use rn=0', () => {
    const isSupportedSpy = vi.spyOn(shaka.net.HttpFetchPlugin, 'isSupported').mockReturnValue(true);
    const makeFakePlayer = () =>
      ({
        getNetworkingEngine: () => ({
          registerRequestFilter: vi.fn(),
          unregisterRequestFilter: vi.fn(),
          registerResponseFilter: vi.fn(),
          unregisterResponseFilter: vi.fn(),
        }),
      }) as unknown as shaka.Player;

    const sharedMetaA = {
      getRequestMetadata: vi.fn((url: string) => (new URL(url).searchParams.get('rn') === '0' ? { isSABR: true } : undefined)),
    };
    const deckA = new ShakaPlayerAdapter();
    const deckB = new ShakaPlayerAdapter();
    deckA.initialize(makeFakePlayer(), sharedMetaA as never, undefined as never);
    deckB.initialize(makeFakePlayer(), { getRequestMetadata: () => undefined } as never, undefined as never);

    const uriA = 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1&rn=0&id=a';
    const uriB = 'https://rr2---sn.googlevideo.com/videoplayback?sabr=1&rn=0&id=b';
    (deckA as unknown as { ownedUris: Set<string> }).ownedUris.add(uriA);
    (deckB as unknown as { ownedUris: Set<string> }).ownedUris.add(uriB);

    expect(deckA.ownsRequestUri(uriA)).toBe(true);
    expect(deckA.ownsRequestUri(uriB)).toBe(false);
    expect(deckB.ownsRequestUri(uriB)).toBe(true);
    expect(deckB.ownsRequestUri(uriA)).toBe(false);

    deckA.dispose();
    deckB.dispose();
    isSupportedSpy.mockRestore();
  });

  it('throws recoverable error when sabrContextUpdate has an empty value instead of returning 0 bytes', async () => {
    const adapter = new ShakaPlayerAdapter();
    const upstream = 'https://rr2---sn.googlevideo.com/videoplayback?expire=123&sabr=1&rn=2';
    const metaEmptyCtx = {
      isSABR: true,
      streamInfo: { sabrContextUpdate: { type: 1, value: new Uint8Array(0) } },
    };

    const call = (
      adapter as unknown as {
        handleUmpResponse: (
          response: Response,
          requestMetadata: unknown,
          uri: string,
          request: shaka.extern.Request,
          requestType: shaka.net.NetworkingEngine.RequestType,
          progressUpdated: () => void,
          abortController: AbortController,
          minBytes: number,
        ) => Promise<shaka.extern.Response>;
      }
    ).handleUmpResponse(
      {
        status: 200,
        ok: true,
        url: `http://127.0.0.1:54321/tok/proxy?url=${encodeURIComponent(upstream)}`,
        headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
        body: null,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response,
      metaEmptyCtx,
      upstream,
      { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      shaka.net.NetworkingEngine.RequestType.SEGMENT,
      () => {},
      new AbortController(),
      0,
    );

    await expect(call).rejects.toMatchObject({
      code: shaka.util.Error.Code.HTTP_ERROR,
      data: expect.arrayContaining(['Empty response with no redirect information']),
    });
  });

  it('keeps consecutiveUmpErrors during timeupdate when buffered < 2s and clears once buffered >= 5s', () => {
    const audio = new Audio();
    Object.defineProperty(audio, 'currentTime', { value: 10, writable: true, configurable: true });
    let bufferedEnd = 11.2;
    Object.defineProperty(audio, 'buffered', {
      configurable: true,
      get: () => ({ length: 1, start: () => 0, end: () => bufferedEnd }),
    });

    const engine = new YouTubeEngine(audio);
    const internals = engine as unknown as {
      current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } | null;
      consecutiveUmpErrors: { videoId: string; count: number };
    };
    internals.current = { videoId: 'vid-buf', client: 'VISIONOS', signed: false, mode: 'SABR' };
    internals.consecutiveUmpErrors = { videoId: 'vid-buf', count: 2 };

    audio.dispatchEvent(new Event('timeupdate'));
    expect(internals.consecutiveUmpErrors.count).toBe(2);

    bufferedEnd = 16;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(internals.consecutiveUmpErrors.count).toBe(0);
  });

  it('retries play() after firstAudio when initial play() rejects with AbortError in loadMode', async () => {
    const audio = new Audio();
    Object.defineProperty(audio, 'paused', { value: true, writable: true, configurable: true });
    const playSpy = vi
      .spyOn(audio, 'play')
      .mockRejectedValueOnce(new DOMException('interrupted by load', 'AbortError'))
      .mockImplementationOnce(async () => {
        Object.defineProperty(audio, 'paused', { value: false, writable: true, configurable: true });
      });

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
      sabrManifest: ReturnType<typeof vi.fn>;
      selectAudio: ReturnType<typeof vi.fn>;
      firstAudio: ReturnType<typeof vi.fn>;
    };
    engineAny.sabrManifest = vi.fn(async () => '<MPD />');
    engineAny.selectAudio = vi.fn(() => ({
      label: '251 opus 140kbps',
      stats: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2 },
    }));
    engineAny.firstAudio = vi.fn(async () => {});

    const fakePlayer = {
      unload: vi.fn(async () => {}),
      load: vi.fn(async () => {}),
      seekRange: () => ({ start: 0, end: 240 }),
    } as unknown as shaka.Player;
    const resolved = {
      videoId: 'vid-abort-retry',
      client: 'VISIONOS',
      signed: false,
      yt: {} as resolver.ResolvedPlayer['yt'],
      info: {
        basic_info: { title: 'Track', author: 'Artist', duration: 240, thumbnail: [] },
        streaming_data: {
          server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
          adaptive_formats: [],
        },
        player_config: null,
      },
    } as unknown as resolver.ResolvedPlayer;

    await engineAny.startStream(fakePlayer, resolved, 0, true, 0, true);
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(audio.paused).toBe(false);
  });
});
