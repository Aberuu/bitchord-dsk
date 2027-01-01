import { SabrStreamingAdapter } from 'googlevideo/sabr-streaming-adapter';
import { buildSabrFormat } from 'googlevideo/utils';
import type { LoaderCallbacks, LoaderConfiguration, LoaderContext } from 'hls.js';
import shaka from 'shaka-player/dist/shaka-player.compiled';
import { Constants, Utils, YT, type Innertube } from 'youtubei.js/web';
import { proxyUrl } from '@/desktop/tauriBridge';
import { sanitizePlaybackUri, sanitizeUiErrorMessage } from '../errorSanitizer';
import { timed, trackLog } from '../trackLog';
import { botguard } from './botguard';
import { ytAuthSnapshot } from '@/extension/useYtAuth';
import { getInnertube, getSignedInnertube } from './innertube';
import {
  CLIENT_ATTEMPTS,
  usesWebPo,
  excludeClient,
  playerRequest,
  resolvePlayer,
  UnplayableError,
  type PlayerClientName,
  type ResolvedPlayer,
} from './resolver';
import { ShakaPlayerAdapter } from './ShakaPlayerAdapter';

/** What the engine knows about the track it loaded. */
export interface LoadedTrack {
  videoId: string;
  title: string;
  author: string;
  durationSec: number;
  /** Largest first. */
  thumbnails: { url: string; width: number; height: number }[];
  client: PlayerClientName;
  /** The audio format actually selected, e.g. "251 opus 140kbps". */
  format: string;
  /** The same, field by field, for stats for nerds. */
  stream: StreamStats;
  loudnessDb: number | null;
  isLive?: boolean;
}

/** What stats for nerds shows about the audio stream (the phone's NerdStats.Snapshot). */
export interface StreamStats {
  /** "Opus", "AAC". */
  codec: string | null;
  itag: string | null;
  bitrateKbps: number | null;
  sampleRateHz: number | null;
  channels: number | null;
  /** "direct", "SABR", "live-dash", or "live-hls". */
  mode: 'direct' | 'SABR' | 'live-dash' | 'live-hls';
}

/** A music video's picture: a video-only DASH manifest over the same response's direct URLs. */
export interface VideoStream {
  videoId: string;
  manifest: string;
  /** Width over height of the largest rendition, e.g. 16/9. */
  aspect: number;
  /** Every height the response offers, largest first: what the quality switcher lists. */
  heights: number[];
}

/**
 * A square picture is YouTube's art track (a song): the album artwork as a
 * still video. Only a wider picture is a music video worth playing.
 */
const MIN_VIDEO_ASPECT = 1.2;

export class SupersededError extends Error {
  override readonly name = 'SupersededError';
}

/** How long to wait before re-asking after the server sent no media (its backoffs measured 0-2s). */
const RETRY_STREAMING_SECONDS = 2;
const STALLED_BUFFERED_UMP_THRESHOLD = 4;

/** Upper bound for waiting on BotGuard before falling back to cold-start on WebPO SABR clients. */
const WEBPO_FIRST_REQUEST_TIMEOUT_MS = 5_000;
/** Longer wait right after an SPS=2 attestation refusal so SABR receives a freshly minted real token. */
const WEBPO_REFRESHED_REQUEST_TIMEOUT_MS = 8_000;

/** Waiting longer than this for the first audio means the client's stream isn't going to start. */
const FIRST_AUDIO_TIMEOUT_MS = 15_000;
/** Remember tracks whose direct URLs returned 401/403 so recovery uses SABR instead. */
const DIRECT_REFUSED_TTL_MS = 10 * 60_000;
const MAX_DIRECT_REFUSED = 64;

/**
 * YouTube playback in the browser (prompt §5.2): a player request through
 * YouTube.js, then audio only through Shaka, from the response's direct URLs
 * when it has them (VISIONOS does, and that's what plays; see
 * web/docs/youtube-playback.md) and over SABR through googlevideo otherwise.
 *
 * One engine, one `<audio>` element. Loading a new track supersedes whatever
 * was loading before. A client that fails to stream is excluded for the track
 * and the next one in the walk is tried, at the same position.
 */
export class YouTubeEngine {
  readonly audio: HTMLAudioElement;
  private player: shaka.Player | null = null;
  private adapter: SabrStreamingAdapter | null = null;
  private shakaDetached = false;
  private hls: import('hls.js').default | null = null;
  private liveDashRequestFilter:
    | ((type: shaka.net.NetworkingEngine.RequestType, request: shaka.extern.Request) => void)
    | null = null;
  private yt: Innertube | null = null;
  private generation = 0;
  private loading = false;
  private recovering = false;
  private recoveringVideoId = '';
  private recoveryState: { videoId: string; count: number } = { videoId: '', count: 0 };
  private consecutiveUmpErrors: { videoId: string; count: number } = { videoId: '', count: 0 };
  private stalledBufferedUmp: { videoId: string; bufferedEnd: number; count: number } = {
    videoId: '',
    bufferedEnd: -1,
    count: 0,
  };
  private botguardRefreshedFor = '';
  private abortFirstAudio: ((error: unknown) => void) | null = null;
  private pendingLoadError: unknown = null;
  private directRefused = new Map<string, number>();
  private current: {
    videoId: string;
    client: PlayerClientName;
    signed: boolean;
    mode: 'direct' | 'SABR' | 'live-dash' | 'live-hls';
  } | null = null;
  /** The response the playing track streams from, when it has direct URLs; the video picture comes from it too. */
  private direct: ResolvedPlayer | null = null;
  private preferredCodecs: string[];

  /** Raised when a track can't be played at all, after every fallback. */
  onFatal: (videoId: string, message: string, permanent: boolean) => void = () => {};
  /** Raised when the engine moved a track to another client mid-playback. */
  onRecovered: (track: LoadedTrack) => void = () => {};
  /** Consulted before mid-stream recovery so an already-stalled <audio> resumes if playback was intended. */
  shouldResumeOnRecover: () => boolean = () => true;

  /** True while the engine is switching clients/reloading internally (suppresses transient pause events). */
  get isRecovering(): boolean {
    return this.recovering;
  }

  constructor(audio: HTMLAudioElement) {
    this.audio = audio;
    // Opus (itag 251) when the browser can decode it in MSE, AAC (140)
    // otherwise, which is Safari: unsupported, but it must not crash.
    const opus = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/webm; codecs="opus"');
    this.preferredCodecs = opus ? ['opus', 'mp4a'] : ['mp4a'];
    // Clear UMP error tracking once buffer health recovers or advances past a stall point.
    this.audio.addEventListener('timeupdate', () => {
      if (!this.current) return;
      if (
        this.consecutiveUmpErrors.videoId === this.current.videoId &&
        this.consecutiveUmpErrors.count > 0 &&
        bufferedAheadSec(this.audio) >= 5
      ) {
        this.consecutiveUmpErrors = { videoId: '', count: 0 };
      }
      if (
        this.stalledBufferedUmp.videoId === this.current.videoId &&
        this.stalledBufferedUmp.count > 0 &&
        bufferedEndSec(this.audio) > this.stalledBufferedUmp.bufferedEnd + 0.5
      ) {
        this.stalledBufferedUmp = { videoId: '', bufferedEnd: -1, count: 0 };
      }
    });
  }

  private async ensurePlayer(): Promise<shaka.Player> {
    if (this.player) return this.player;
    shaka.polyfill.installAll();
    if (!shaka.Player.isBrowserSupported()) throw new Error('This browser can’t play YouTube streams (no Media Source Extensions)');
    const player = new shaka.Player();
    player.configure({
      manifest: { disableVideo: true, disableText: true, disableThumbnails: true },
      abr: { enabled: false },
      preferredAudioCodecs: this.preferredCodecs,
      // Based on Kira's streaming settings, with one measured change.
      //
      // The SABR server paces delivery and answers requests past what it's
      // willing to send with no media; Shaka treats those as failures. Kira
      // lets Shaka retry them (8 attempts, exponential backoff), but a Shaka
      // retry re-sends the same request object, and googlevideo builds the
      // SABR body once, in a request filter. So every retry replays a stale
      // body: the old player time and the cold-start PO token minted before
      // the real one was ready (measured: retries a minute later still carried
      // the body built at 0.4s). With no Shaka-level retries, the failure
      // callback restarts streaming instead, which builds a fresh request.
      streaming: {
        bufferingGoal: 30,
        rebufferingGoal: 0.01,
        bufferBehind: 300,
        retryParameters: { maxAttempts: 1, baseDelay: 1000, backoffFactor: 1, fuzzFactor: 0.5, timeout: 30_000 },
        // Refusals, active recoveries, critical non-UMP errors, and repeated stalled/starved UMP errors escalate immediately.
        failureCallback: (error: shaka.util.Error) => {
          if (!this.current || (this.recovering && !this.loading)) return;
          if (isRefusal(error)) return;
          if (
            error.severity === shaka.util.Error.Severity.CRITICAL &&
            !isEmptyOrAbortedUmpError(error)
          ) {
            return;
          }
          if (this.loading) {
            if (isEmptyOrAbortedUmpError(error) && this.consecutiveUmpErrors.count >= 3) {
              return;
            }
            player.retryStreaming(RETRY_STREAMING_SECONDS);
            return;
          }
          if (
            isEmptyOrAbortedUmpError(error) &&
            ((bufferedAheadSec(this.audio) < 2 && this.consecutiveUmpErrors.count >= 3) ||
              this.stalledBufferedUmp.count >= STALLED_BUFFERED_UMP_THRESHOLD)
          ) {
            return;
          }
          player.retryStreaming(RETRY_STREAMING_SECONDS);
        },
      },
    });
    await player.attach(this.audio);
    player.addEventListener('error', (event) => this.onShakaError((event as unknown as { detail: shaka.util.Error }).detail));
    this.player = player;
    return player;
  }

  /** Pays the cold costs before the first tap (InnerTubeXResolver.warm): the session, the player script, BotGuard. */
  async warm(): Promise<void> {
    this.yt ??= await getInnertube();
    await botguard.init().catch((error: unknown) => trackLog.w(`BotGuard warm-up failed: ${String(error)}`));
  }

  private shouldPreferSabr(videoId: string): boolean {
    const until = this.directRefused.get(videoId);
    if (until === undefined) return false;
    if (until <= Date.now()) {
      this.directRefused.delete(videoId);
      return false;
    }
    return true;
  }

  private markDirectRefused(videoId: string) {
    if (this.directRefused.size >= MAX_DIRECT_REFUSED) this.directRefused.clear();
    this.directRefused.set(videoId, Date.now() + DIRECT_REFUSED_TTL_MS);
  }

  /**
   * Loads [videoId] and starts it at [startSec]. Resolves once audio is
   * actually flowing; rejects with [UnplayableError] for a settled "no",
   * [SupersededError] if another load replaced this one.
   */
  async load(videoId: string, { startSec = 0, autoplay = true, preferSabr = true } = {}): Promise<LoadedTrack> {
    const generation = ++this.generation;
    const isRecovery = this.recovering && this.recoveringVideoId === videoId;
    if (!isRecovery) {
      this.recovering = false;
      this.recoveringVideoId = '';
    }
    this.loading = true;
    this.pendingLoadError = null;
    this.consecutiveUmpErrors = { videoId: '', count: 0 };
    this.stalledBufferedUmp = { videoId: '', bufferedEnd: -1, count: 0 };
    if (this.botguardRefreshedFor !== videoId) this.botguardRefreshedFor = '';
    const started = performance.now();
    trackLog.i(`loading at ${startSec.toFixed(1)}s`, videoId);
    try {
      const player = await this.ensurePlayer();
      this.yt ??= await timed('InnerTube session', videoId, getInnertube);
      void botguard.init().catch((error: unknown) => trackLog.w(`BotGuard init failed: ${String(error)}`, videoId));

      const skip = new Set<PlayerClientName>();
      let lastError: unknown = null;
      let yt = this.yt;
      let signed = false;
      let triedSigned = false;
      let triedAnon = true;
      for (let attempt = 0; attempt < CLIENT_ATTEMPTS; attempt++) {
        let resolved: ResolvedPlayer;
        try {
          resolved = await timed('player request', videoId, () =>
            resolvePlayer(yt, videoId, skip, signed, !isRecovery),
          );
        } catch (error) {
          const poolExhausted =
            skip.size > 0 && error instanceof Error && error.message === 'No YouTube client would play this track';
          if (!poolExhausted) lastError = error;
          const isPermanentNonAge = error instanceof UnplayableError && !error.ageGated;
          if (!isPermanentNonAge && !triedSigned && ytAuthSnapshot().signedIn) {
            trackLog.i(
              error instanceof UnplayableError && error.ageGated
                ? 'age-restricted; asking again signed in'
                : 'anonymous clients failed; trying signed-in InnerTube session',
              videoId,
            );
            yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
            signed = true;
            triedSigned = true;
            skip.clear();
            attempt = -1;
            continue;
          }
          if (!isPermanentNonAge && signed && !triedAnon) {
            trackLog.i('signed-in clients failed; falling back to anonymous InnerTube session', videoId);
            yt = this.yt;
            signed = false;
            triedAnon = true;
            skip.clear();
            attempt = -1;
            continue;
          }
          if (poolExhausted && lastError) break;
          throw error;
        }
        this.checkCurrent(generation);
        try {
          const useSabr = preferSabr || this.shouldPreferSabr(videoId);
          const track = await this.startStream(player, resolved, startSec, autoplay, generation, useSabr);
          this.consecutiveUmpErrors = { videoId: '', count: 0 };
          this.stalledBufferedUmp = { videoId: '', bufferedEnd: -1, count: 0 };
          trackLog.i(
            `playing via ${track.client}, ${track.format}, first audio after ${Math.round(performance.now() - started)}ms`,
            videoId,
          );
          return track;
        } catch (error) {
          if (error instanceof SupersededError) throw error;
          if (
            isAttestationError(error) &&
            usesWebPo(resolved.client) &&
            this.botguardRefreshedFor !== videoId
          ) {
            this.botguardRefreshedFor = videoId;
            botguard.invalidate();
            if (error.data?.[0] === 'Stream attestation required') {
              trackLog.w(`${resolved.client} attestation refused during load; refreshing BotGuard and retrying`, videoId);
              lastError = error;
              attempt -= 1;
              continue;
            }
            trackLog.w(`${resolved.client} stream refused during load; refreshing BotGuard`, videoId);
          }
          lastError = error;
          skip.add(resolved.client);
          excludeClient(videoId, resolved.client, `streaming failed: ${describe(error)}`, resolved.signed);
        }
        if (
          attempt === CLIENT_ATTEMPTS - 1 &&
          !triedSigned &&
          ytAuthSnapshot().signedIn &&
          !(lastError instanceof UnplayableError && !lastError.ageGated)
        ) {
          trackLog.i('anonymous streaming clients exhausted; trying signed-in session', videoId);
          yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
          signed = true;
          triedSigned = true;
          skip.clear();
          attempt = -1;
        }
      }
      throw lastError instanceof Error ? lastError : new Error('No YouTube client could stream this track');
    } catch (error) {
      if (error instanceof SupersededError) throw error;
      trackLog.e(`load failed: ${describe(error)}`, videoId);
      if (error instanceof UnplayableError) throw error;
      throw new Error(formatPlaybackError(error));
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  private checkCurrent(generation: number) {
    if (generation !== this.generation) throw new SupersededError('Replaced by a newer load');
  }

  private cleanupLivePlayback() {
    if (this.hls) {
      const prevHls = this.hls;
      this.hls = null;
      prevHls.destroy();
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    if (this.liveDashRequestFilter) {
      this.player?.getNetworkingEngine()?.unregisterRequestFilter(this.liveDashRequestFilter);
      this.liveDashRequestFilter = null;
    }
  }

  private async playAndWaitFirstAudio(videoId: string, autoplay: boolean, generation: number): Promise<void> {
    if (autoplay) {
      let autoplayBlocked = false;
      const attemptPlay = async (allowAbort: boolean): Promise<void> => {
        try {
          await this.audio.play();
        } catch (error: unknown) {
          // Autoplay without a gesture is refused; the track stays loaded for a tap.
          if (error instanceof DOMException && error.name === 'NotAllowedError') {
            autoplayBlocked = true;
            trackLog.w('autoplay was blocked by the browser; waiting for a tap', videoId);
            return;
          }
          if (allowAbort && error instanceof DOMException && error.name === 'AbortError') {
            return;
          }
          throw error;
        }
      };
      await attemptPlay(true);
      await this.firstAudio(generation);
      this.checkCurrent(generation);
      if (this.audio.paused && !autoplayBlocked) {
        await attemptPlay(false);
      }
    } else {
      await this.firstAudio(generation);
    }
  }

  private async startLiveStream(
    player: shaka.Player,
    resolved: ResolvedPlayer,
    autoplay: boolean,
    generation: number,
  ): Promise<LoadedTrack> {
    const { videoId, client, info, signed } = resolved;
    const dashUrl = info.streaming_data?.dash_manifest_url;
    const hlsUrl = info.streaming_data?.hls_manifest_url;
    const basic = info.basic_info;
    const thumbnails = [...(basic.thumbnail ?? [])]
      .map((t) => ({ url: t.url, width: t.width, height: t.height }))
      .sort((a, b) => b.width - a.width);

    const loadLiveDash = async (manifestUrl: string): Promise<LoadedTrack> => {
      this.cleanupLivePlayback();
      const prevAdapter = this.adapter;
      this.adapter = null;
      prevAdapter?.dispose();
      if (this.shakaDetached) {
        await player.attach(this.audio);
        this.shakaDetached = false;
      }
      await player.unload();
      this.direct = null;
      this.pendingLoadError = null;
      this.consecutiveUmpErrors = { videoId: '', count: 0 };

      for (const scheme of ['http', 'https']) {
        shaka.net.NetworkingEngine.registerScheme(
          scheme,
          shaka.net.HttpFetchPlugin.parse,
          shaka.net.NetworkingEngine.PluginPriority.FALLBACK,
        );
      }
      const filter = (
        _type: shaka.net.NetworkingEngine.RequestType,
        request: shaka.extern.Request,
      ) => {
        request.uris = request.uris.map((u) => {
          if (u.startsWith('http://127.0.0.1:') || u.startsWith('http://localhost:')) return u;
          return proxyUrl(u);
        });
      };
      this.liveDashRequestFilter = filter;
      player.getNetworkingEngine()?.registerRequestFilter(filter);
      this.current = { videoId, client, signed, mode: 'live-dash' };

      // Omit startTime so Shaka joins the live edge instead of the start of the DVR window.
      await timed(`${client} live-dash load`, videoId, () =>
        player.load(proxyUrl(manifestUrl), undefined, 'application/dash+xml'),
      );
      this.checkCurrent(generation);
      const selected = this.selectAudio(player);
      await this.playAndWaitFirstAudio(videoId, autoplay, generation);
      this.checkCurrent(generation);

      return {
        videoId,
        title: basic.title ?? '',
        author: basic.author ?? '',
        durationSec: 0,
        thumbnails,
        client,
        format: `${selected.label} LIVE`,
        stream: { ...selected.stats, mode: 'live-dash' },
        loudnessDb: info.player_config?.audio_config?.loudness_db ?? null,
        isLive: true,
      };
    };

    const loadLiveHls = async (masterUrl: string): Promise<LoadedTrack> => {
      this.cleanupLivePlayback();
      const prevAdapter = this.adapter;
      this.adapter = null;
      prevAdapter?.dispose();
      await player.unload();
      // Detach Shaka before attaching hls.js so both never fight over MediaSource.
      if (!this.shakaDetached && typeof player.detach === 'function') {
        await player.detach();
        this.shakaDetached = true;
      }
      this.direct = null;
      this.pendingLoadError = null;
      this.consecutiveUmpErrors = { videoId: '', count: 0 };

      const controller = new AbortController();
      const fetchTimer = setTimeout(() => controller.abort(), 12_000);
      let masterText: string;
      try {
        const resp = await fetch(proxyUrl(masterUrl), { signal: controller.signal });
        if (!resp.ok) throw new Error(`Live HLS master answered ${resp.status}`);
        masterText = await resp.text();
      } finally {
        clearTimeout(fetchTimer);
      }
      this.checkCurrent(generation);

      const picked = pickLiveHlsAudioPlaylist(masterText, masterUrl);
      const { default: Hls } = await import('hls.js');
      if (!Hls.isSupported()) {
        throw new Error('HLS playback is not supported in this browser');
      }
      this.checkCurrent(generation);

      const BaseLoader = Hls.DefaultConfig.loader;
      class ProxiedHlsLoader extends BaseLoader {
        override load(
          context: LoaderContext,
          config: LoaderConfiguration,
          callbacks: LoaderCallbacks<LoaderContext>,
        ) {
          context.url = proxyUrl(context.url);
          super.load(context, config, callbacks);
        }
      }

      const hls = new Hls({
        enableWorker: false,
        lowLatencyMode: false,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 8,
        loader: ProxiedHlsLoader as unknown as typeof Hls.DefaultConfig.loader,
      });
      this.hls = hls;
      this.current = { videoId, client, signed, mode: 'live-hls' };

      let midStreamRecovered = false;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const manifestTimer = setTimeout(() => {
          finish(new Error('Live HLS manifest timed out'));
        }, FIRST_AUDIO_TIMEOUT_MS);
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(manifestTimer);
          if (err) {
            if (this.hls === hls) {
              this.hls = null;
              hls.destroy();
            }
            reject(err);
          } else {
            resolve();
          }
        };
        hls.once(Hls.Events.MANIFEST_PARSED, () => {
          if (generation !== this.generation) {
            finish(new SupersededError('Replaced by a newer load'));
            return;
          }
          finish();
        });
        hls.on(Hls.Events.ERROR, (_ev, data) => {
          if (!data.fatal) return;
          if (!settled) {
            finish(new Error(`Live HLS failed (${data.details})`));
            return;
          }
          if (this.hls !== hls || generation !== this.generation) return;
          if (!midStreamRecovered && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            midStreamRecovered = true;
            hls.startLoad();
            return;
          }
          if (!midStreamRecovered && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            midStreamRecovered = true;
            hls.recoverMediaError();
            return;
          }
          this.recoverFromMidStreamFailure(
            { videoId, client, signed, mode: 'live-hls' },
            new Error(`Live HLS failed (${data.details})`),
            false,
            false,
          );
        });
        hls.attachMedia(this.audio);
        hls.loadSource(picked.url);
      });
      this.checkCurrent(generation);

      await this.playAndWaitFirstAudio(videoId, autoplay, generation);
      this.checkCurrent(generation);

      const labelParts = [
        picked.itag,
        picked.codec ?? 'AAC',
        picked.bitrateKbps ? `${picked.bitrateKbps}kbps` : null,
        'LIVE',
      ].filter(Boolean);
      return {
        videoId,
        title: basic.title ?? '',
        author: basic.author ?? '',
        durationSec: 0,
        thumbnails,
        client,
        format: labelParts.join(' '),
        stream: {
          codec: picked.codec ?? 'AAC',
          itag: picked.itag,
          bitrateKbps: picked.bitrateKbps,
          sampleRateHz: 44100,
          channels: 2,
          mode: 'live-hls',
        },
        loudnessDb: info.player_config?.audio_config?.loudness_db ?? null,
        isLive: true,
      };
    };

    if (dashUrl) {
      try {
        return await loadLiveDash(dashUrl);
      } catch (dashErr) {
        if (dashErr instanceof SupersededError) throw dashErr;
        if (!hlsUrl) throw dashErr;
        trackLog.w(`${client} live DASH failed (${describe(dashErr)}); retrying live HLS`, videoId);
        this.checkCurrent(generation);
        return await loadLiveHls(hlsUrl);
      }
    }
    if (hlsUrl) {
      return await loadLiveHls(hlsUrl);
    }
    throw new Error('Live stream has no playable manifest');
  }

  private async startStream(
    player: shaka.Player,
    resolved: ResolvedPlayer,
    startSec: number,
    autoplay: boolean,
    generation: number,
    preferSabr = true,
  ): Promise<LoadedTrack> {
    if (resolved.info.basic_info.is_live === true) {
      return this.startLiveStream(player, resolved, autoplay, generation);
    }
    const { videoId, client, info, signed } = resolved;
    const hasDirect = hasDirectAudio(info);
    const hasSabr = !!info.streaming_data?.server_abr_streaming_url;
    let useDirect = hasDirect && !(preferSabr && hasSabr);
    let directPot: string | null | undefined = undefined;

    if (useDirect && usesWebPo(client)) {
      const minted = await botguard.mint(videoId).catch((error: unknown) => {
        trackLog.w(`WebPO mint failed for ${client} direct stream: ${String(error)}`, videoId);
        return undefined;
      });
      if (!minted && hasSabr) {
        trackLog.w(`${client} has no WebPO token; switching from direct to SABR`, videoId);
        useDirect = false;
      } else {
        directPot = minted ?? null;
      }
    }

    const loadMode = async (direct: boolean): Promise<LoadedTrack> => {
      this.cleanupLivePlayback();
      const prevAdapter = this.adapter;
      this.adapter = null;
      prevAdapter?.dispose();
      if (this.shakaDetached) {
        await player.attach(this.audio);
        this.shakaDetached = false;
      }
      await player.unload();
      this.direct = null;
      this.pendingLoadError = null;
      this.consecutiveUmpErrors = { videoId: '', count: 0 };
      const mode: 'direct' | 'SABR' = direct ? 'direct' : 'SABR';
      this.current = { videoId, client, signed, mode };

      const manifest = direct
        ? await this.directManifest(resolved, directPot)
        : await this.sabrManifest(player, resolved);
      this.checkCurrent(generation);

      await timed(`${client} ${mode} load`, videoId, () =>
        player.load(`data:application/dash+xml;base64,${btoa(manifest)}`, startSec, 'application/dash+xml'),
      );
      this.checkCurrent(generation);
      const selected = this.selectAudio(player);
      const format = `${selected.label} ${mode}`;
      if (direct || hasDirectVideo(info)) this.direct = resolved;

      await this.playAndWaitFirstAudio(videoId, autoplay, generation);
      this.checkCurrent(generation);

      const basic = info.basic_info;
      return {
        videoId,
        title: basic.title ?? '',
        author: basic.author ?? '',
        durationSec: basic.duration ?? Math.round(player.seekRange().end),
        thumbnails: [...(basic.thumbnail ?? [])]
          .map((t) => ({ url: t.url, width: t.width, height: t.height }))
          .sort((a, b) => b.width - a.width),
        client,
        format,
        stream: { ...selected.stats, mode },
        loudnessDb: info.player_config?.audio_config?.loudness_db ?? null,
      };
    };

    try {
      return await loadMode(useDirect);
    } catch (error) {
      if (error instanceof SupersededError) throw error;
      if (useDirect && hasSabr && isRefusalError(error)) {
        this.markDirectRefused(videoId);
        trackLog.w(`${client} direct stream refused (${describe(error)}); retrying with SABR`, videoId);
        this.checkCurrent(generation);
        return await loadMode(false);
      }
      if (!useDirect && hasDirect && !this.shouldPreferSabr(videoId)) {
        trackLog.w(`${client} SABR failed (${describe(error)}); retrying direct`, videoId);
        this.checkCurrent(generation);
        return await loadMode(true);
      }
      throw error;
    }
  }

  /**
   * A plain DASH manifest over the response's own audio URLs, which Shaka
   * fetches by byte range. This is how Android plays YouTube: InnerTubeX runs
   * with SABR off and plays the direct URLs a client like VISIONOS returns.
   * YouTube.js deciphers each URL (signature and n parameter) with the player
   * script while rendering the manifest.
   */
  private async directManifest({ videoId, client, info }: ResolvedPlayer, potOverride?: string | null): Promise<string> {
    // The SABR adapter's dispose() unregisters Shaka's http(s) schemes
    // outright; put Shaka's own fetch plugin back before a plain load.
    for (const scheme of ['http', 'https']) {
      shaka.net.NetworkingEngine.registerScheme(
        scheme,
        shaka.net.HttpFetchPlugin.parse,
        shaka.net.NetworkingEngine.PluginPriority.FALLBACK,
      );
    }
    // BotGuard clients attach the streaming token to every media URL, as
    // InnerTubeX does on Android (`pot`, bound to the videoId).
    const pot =
      potOverride !== undefined
        ? potOverride ?? undefined
        : usesWebPo(client)
          ? await botguard.mint(videoId).catch((error: unknown) => {
              trackLog.w(`WebPO mint failed for ${client} direct manifest: ${String(error)}`, videoId);
              return undefined;
            })
          : undefined;
    return info.toDash({
      format_filter: (format) => format.has_video || !format.has_audio,
      url_transformer: (url) => {
        if (pot) url.searchParams.set('pot', pot);
        return new URL(proxyUrl(url.toString()));
      },
      manifest_options: { include_thumbnails: false },
    });
  }

  /**
   * The playing track's picture, if it's a music video: its video-only
   * renditions from the same response, as a DASH manifest for a second,
   * muted player. Null for a song (YouTube's square art track), for a track
   * that streams over SABR, and while nothing is loaded.
   *
   * [height] keeps only the renditions of that height, which is how a picked
   * quality is held: Shaka would otherwise drop every codec but the preferred
   * one (StreamUtils.chooseCodecsAndFilterManifest), and YouTube's H.264
   * ladder stops at 1080p, so 1440p and 2160p are only reachable with the
   * manifest cut down to them.
   */
  async videoStream(height: number | null = null): Promise<VideoStream | null> {
    const resolved = this.direct;
    if (!resolved) return null;
    const { videoId, client, info } = resolved;
    const pictures = (info.streaming_data?.adaptive_formats ?? []).filter(
      (f) => f.has_video && !f.has_audio && f.width && f.height && (f.url || f.signature_cipher || f.cipher),
    );
    const largest = pictures.sort((a, b) => b.width! * b.height! - a.width! * a.height!)[0];
    if (!largest || largest.width! / largest.height! < MIN_VIDEO_ASPECT) return null;
    const heights = [...new Set(pictures.map((f) => f.height!))].sort((a, b) => b - a);
    const wanted = height !== null && heights.includes(height) ? height : null;
    const pot = usesWebPo(client)
      ? await botguard.mint(videoId).catch((error: unknown) => {
          trackLog.w(`WebPO mint failed for ${client} video stream: ${String(error)}`, videoId);
          return undefined;
        })
      : undefined;
    const manifest = await info.toDash({
      // YouTube.js drops the formats this returns true for.
      format_filter: (format) => !format.has_video || format.has_audio || (wanted !== null && format.height !== wanted),
      url_transformer: (url) => {
        if (pot) url.searchParams.set('pot', pot);
        return new URL(proxyUrl(url.toString()));
      },
      manifest_options: { include_thumbnails: false },
    });
    return { videoId, manifest, aspect: largest.width! / largest.height!, heights };
  }

  /** The SABR session: googlevideo's adapter in front of Shaka (Kira, googlevideo's example). */
  private async sabrManifest(player: shaka.Player, { videoId, client, info, yt }: ResolvedPlayer): Promise<string> {
    const streaming = info.streaming_data!;
    const adapter = new SabrStreamingAdapter({
      playerAdapter: new ShakaPlayerAdapter(),
      clientInfo: sabrClientInfo(client, yt),
    });

    // VISIONOS SABR also requires WebPO attestation past ~60s; native Android/VR/iOS clients do not.
    if (sabrUsesWebPo(client)) {
      const coldStart = await botguard.coldStartToken(videoId).catch(() => '');
      let webPoToken: string | undefined;
      let mintPromise: Promise<string | undefined> | null = null;
      const startMint = () => {
        if (webPoToken || mintPromise) return mintPromise;
        mintPromise = botguard
          .mint(videoId)
          .then((token) => {
            if (token) webPoToken = token;
            return token;
          })
          .catch((error: unknown) => {
            trackLog.w(`WebPO mint failed for ${client} SABR stream: ${String(error)}`, videoId);
            return undefined;
          })
          .finally(() => {
            mintPromise = null;
          });
        return mintPromise;
      };

      adapter.onMintPoToken(async () => {
        if (webPoToken) return webPoToken;
        const minting = startMint();
        if (!minting) return coldStart;
        const timeoutMs =
          this.botguardRefreshedFor === videoId
            ? WEBPO_REFRESHED_REQUEST_TIMEOUT_MS
            : WEBPO_FIRST_REQUEST_TIMEOUT_MS;
        const raced = await Promise.race([
          minting,
          new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
        ]);
        return raced ?? webPoToken ?? coldStart;
      });
    }

    adapter.onReloadPlayerResponse(async (reloadContext) => {
      trackLog.d(`SABR asked for a fresh player response (${client})`, videoId);
      const response = await playerRequest(yt, videoId, client, reloadContext);
      const reloaded = new YT.VideoInfo([response], yt.actions, Utils.generateRandomString(16));
      adapter.setStreamingURL(await yt.session.player!.decipher(reloaded.streaming_data?.server_abr_streaming_url));
      adapter.setUstreamerConfig(
        (reloaded.player_config ?? info.player_config)?.media_common_config.media_ustreamer_request_config
          ?.video_playback_ustreamer_config,
      );
    });

    adapter.attach(player);
    this.adapter = adapter;

    adapter.setStreamingURL(await yt.session.player!.decipher(streaming.server_abr_streaming_url));
    adapter.setUstreamerConfig(info.player_config?.media_common_config.media_ustreamer_request_config?.video_playback_ustreamer_config);
    adapter.setServerAbrFormats(streaming.adaptive_formats.map(buildSabrFormat));

    return info.toDash({
      manifest_options: { is_sabr: true, captions_format: 'vtt', include_thumbnails: false },
    });
  }

  /** Picks Opus 251 (else AAC 140): the preferred codec's highest bitrate, avoiding DRC renditions. */
  private selectAudio(player: shaka.Player): { label: string; stats: Omit<StreamStats, 'mode'> } {
    const tracks = player.getVariantTracks().filter((t) => !/drc/i.test(t.originalAudioId ?? ''));
    const statsOf = (t: shaka.extern.Track) => ({
      codec: codecName(t.audioCodec),
      itag: (t.originalAudioId ?? '').split('-')[0] || null,
      bitrateKbps: Math.round((t.audioBandwidth ?? t.bandwidth) / 1000) || null,
      sampleRateHz: t.audioSamplingRate,
      channels: t.channelsCount,
    });
    for (const codec of this.preferredCodecs) {
      const best = tracks
        .filter((t) => t.audioCodec?.startsWith(codec))
        .sort((a, b) => (b.audioBandwidth ?? b.bandwidth) - (a.audioBandwidth ?? a.bandwidth))[0];
      if (best) {
        if (!best.active) player.selectVariantTrack(best, true);
        const itag = (best.originalAudioId ?? '').split('-')[0];
        return { label: `${itag} ${codec} ${Math.round((best.audioBandwidth ?? best.bandwidth) / 1000)}kbps`, stats: statsOf(best) };
      }
    }
    const active = player.getVariantTracks().find((t) => t.active);
    return active
      ? { label: `${active.originalAudioId} ${active.audioCodec}`, stats: statsOf(active) }
      : { label: 'unknown', stats: { codec: null, itag: null, bitrateKbps: null, sampleRateHz: null, channels: null } };
  }

  /** Resolves once the element has data to play, or rejects early on stream refusal / timeout. */
  private firstAudio(generation: number): Promise<void> {
    if (this.pendingLoadError) {
      const error = this.pendingLoadError;
      this.pendingLoadError = null;
      return Promise.reject(error);
    }
    const audio = this.audio;
    if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        audio.removeEventListener('canplay', done);
        if (this.abortFirstAudio === fail) this.abortFirstAudio = null;
      };
      const done = () => {
        cleanup();
        if (generation !== this.generation) reject(new SupersededError('Replaced by a newer load'));
        else resolve();
      };
      const fail = (error: unknown) => {
        cleanup();
        reject(error);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`no audio within ${FIRST_AUDIO_TIMEOUT_MS / 1000}s`));
      }, FIRST_AUDIO_TIMEOUT_MS);
      this.abortFirstAudio = fail;
      audio.addEventListener('canplay', done);
    });
  }

  /**
   * After the track started: if googlevideo refused this client (HTTP 401/403,
   * or stream protection saying a token is required), exclude it and pick the
   * track up on the next client where it stopped. Anything else is the
   * server's pacing or a transient failure, which the failure callback retries.
   */
  private onShakaError(error: shaka.util.Error) {
    const current = this.current;
    const line = `Shaka error ${error.code} (severity ${error.severity}): ${describe(error)}`;
    const critical = error.severity === shaka.util.Error.Severity.CRITICAL;
    if (this.loading) {
      if (current && isEmptyOrAbortedUmpError(error)) {
        if (this.consecutiveUmpErrors.videoId !== current.videoId) {
          this.consecutiveUmpErrors = { videoId: current.videoId, count: 0 };
        }
        this.consecutiveUmpErrors.count += 1;
        if (this.consecutiveUmpErrors.count >= 3) {
          trackLog.w(`${line} (load failed after ${this.consecutiveUmpErrors.count} empty UMP responses)`, current.videoId);
          this.pendingLoadError = error;
          this.abortFirstAudio?.(error);
          return;
        }
        trackLog.d(`${line} (load retry ${this.consecutiveUmpErrors.count}/3)`, current.videoId);
        return;
      }
      if (isRefusal(error) || (critical && !isEmptyOrAbortedUmpError(error))) {
        trackLog.w(`${line} (failing fast during load)`, current?.videoId ?? null);
        this.pendingLoadError = error;
        this.abortFirstAudio?.(error);
        return;
      }
      trackLog.d(line, current?.videoId ?? null);
      return;
    }

    // Check empty/aborted UMP before critical because Shaka promotes RECOVERABLE 1002 under maxAttempts: 1.
    let escalatedEmptyUmp = false;
    if (current && isEmptyOrAbortedUmpError(error)) {
      if (bufferedAheadSec(this.audio) >= 2) {
        const endSec = bufferedEndSec(this.audio);
        if (
          this.stalledBufferedUmp.videoId !== current.videoId ||
          Math.abs(endSec - this.stalledBufferedUmp.bufferedEnd) >= 0.5
        ) {
          this.stalledBufferedUmp = { videoId: current.videoId, bufferedEnd: endSec, count: 1 };
        } else {
          this.stalledBufferedUmp.count += 1;
        }
        if (this.stalledBufferedUmp.count >= STALLED_BUFFERED_UMP_THRESHOLD) {
          escalatedEmptyUmp = true;
        } else {
          trackLog.d(
            `${line} (pacing while buffered ahead: ${this.stalledBufferedUmp.count}/${STALLED_BUFFERED_UMP_THRESHOLD})`,
            current.videoId,
          );
          return;
        }
      } else {
        if (this.consecutiveUmpErrors.videoId !== current.videoId) {
          this.consecutiveUmpErrors = { videoId: current.videoId, count: 0 };
        }
        const endSec = bufferedEndSec(this.audio);
        const sameFrozenWall =
          this.stalledBufferedUmp.videoId === current.videoId &&
          Math.abs(endSec - this.stalledBufferedUmp.bufferedEnd) < 0.5;
        const carriedStalls = sameFrozenWall ? this.stalledBufferedUmp.count : 0;
        this.consecutiveUmpErrors.count = Math.max(this.consecutiveUmpErrors.count, carriedStalls) + 1;
        if (this.consecutiveUmpErrors.count >= 3) {
          escalatedEmptyUmp = true;
        } else {
          trackLog.w(`${line} (retrying before failover: ${this.consecutiveUmpErrors.count}/3)`, current.videoId);
          return;
        }
      }
    } else if (!critical && !isRefusal(error)) {
      trackLog.d(line, current?.videoId ?? null);
      return;
    }
    trackLog.w(line, current?.videoId ?? null);
    if (!current || (!critical && !isRefusal(error) && !escalatedEmptyUmp)) return;

    this.recoverFromMidStreamFailure(current, error, escalatedEmptyUmp, isRefusal(error));
  }

  private recoverFromMidStreamFailure(
    current: {
      videoId: string;
      client: PlayerClientName;
      signed: boolean;
      mode: 'direct' | 'SABR' | 'live-dash' | 'live-hls';
    },
    error: unknown,
    escalatedEmptyUmp: boolean,
    refusal: boolean,
  ) {
    // Reset recovery counter when switching tracks; stop instead of infinite retries on the same track.
    if (this.recoveryState.videoId !== current.videoId) {
      this.recoveryState = { videoId: current.videoId, count: 0 };
    }
    if (this.recoveryState.count >= CLIENT_ATTEMPTS) {
      void this.stop();
      this.onFatal(current.videoId, formatPlaybackError(error), false);
      return;
    }
    this.recoveryState.count += 1;

    // Recover once per track and client; later errors from the same stream are echoes.
    this.current = null;
    this.recovering = true;
    this.recoveringVideoId = current.videoId;
    this.consecutiveUmpErrors = { videoId: '', count: 0 };
    this.stalledBufferedUmp = { videoId: '', bufferedEnd: -1, count: 0 };
    const shakaErr = error instanceof shaka.util.Error ? error : null;
    const refreshBotguard =
      shakaErr !== null &&
      isAttestationShakaError(shakaErr) &&
      usesWebPo(current.client) &&
      this.botguardRefreshedFor !== current.videoId;
    const retrySameClientAfterRefresh =
      refreshBotguard && shakaErr?.data?.[0] === 'Stream attestation required';
    if (refreshBotguard) {
      this.botguardRefreshedFor = current.videoId;
      botguard.invalidate();
      trackLog.w(`${current.client} attestation refused mid-stream; refreshing BotGuard`, current.videoId);
    }
    const switchToSabr = current.mode === 'direct' && refusal;
    if (switchToSabr) {
      this.markDirectRefused(current.videoId);
      trackLog.w(`${current.client} direct refused mid-stream; switching track to SABR`, current.videoId);
    } else if (!retrySameClientAfterRefresh) {
      excludeClient(
        current.videoId,
        current.client,
        escalatedEmptyUmp
          ? 'repeated empty/aborted UMP response'
          : shakaErr
            ? `stream error ${shakaErr.code}`
            : describe(error),
        current.signed,
      );
    }
    const isLiveMode = current.mode === 'live-dash' || current.mode === 'live-hls';
    const resumeAt = isLiveMode ? 0 : Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
    const wasPlaying = !this.audio.paused || this.shouldResumeOnRecover();
    this.load(current.videoId, { startSec: resumeAt, autoplay: wasPlaying, preferSabr: true })
      .then((track) => {
        this.recovering = false;
        this.recoveringVideoId = '';
        this.onRecovered(track);
      })
      .catch((failure: unknown) => {
        this.recovering = false;
        this.recoveringVideoId = '';
        if (failure instanceof SupersededError) return;
        void this.stop();
        this.onFatal(current.videoId, formatPlaybackError(failure), failure instanceof UnplayableError);
      });
  }

  async stop(): Promise<void> {
    this.generation++;
    this.recovering = false;
    this.recoveringVideoId = '';
    this.pendingLoadError = null;
    this.consecutiveUmpErrors = { videoId: '', count: 0 };
    this.stalledBufferedUmp = { videoId: '', bufferedEnd: -1, count: 0 };
    const abort = this.abortFirstAudio;
    this.abortFirstAudio = null;
    abort?.(new SupersededError('Playback stopped'));
    this.current = null;
    this.direct = null;
    this.cleanupLivePlayback();
    const prevAdapter = this.adapter;
    this.adapter = null;
    prevAdapter?.dispose();
    await this.player?.unload();
  }
}

/** Selects the highest-quality audio-only media playlist from a live HLS master manifest. */
export function pickLiveHlsAudioPlaylist(
  masterPlaylist: string,
  masterUrl: string,
): { url: string; itag: string | null; bitrateKbps: number | null; codec: string | null } {
  const candidates: Array<{ url: string; groupId: string | null; itag: string | null }> = [];
  for (const rawLine of masterPlaylist.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    if (!/(?:[:,\s]|^)TYPE=AUDIO(?:,|$)/i.test(line)) continue;
    const uriMatch = line.match(/URI="([^"]+)"/i);
    if (!uriMatch?.[1]) continue;
    let resolvedUrl: string;
    try {
      resolvedUrl = new URL(uriMatch[1], masterUrl).toString();
    } catch {
      resolvedUrl = uriMatch[1];
    }
    const groupMatch = line.match(/GROUP-ID="([^"]+)"/i);
    const itagMatch = resolvedUrl.match(/\/itag\/(\d+)\//i);
    candidates.push({
      url: resolvedUrl,
      groupId: groupMatch?.[1] ?? null,
      itag: itagMatch?.[1] ?? null,
    });
  }

  const pick234 = candidates.find((c) => c.groupId === '234' || c.itag === '234');
  if (pick234) {
    return { url: pick234.url, itag: '234', bitrateKbps: 128, codec: 'AAC' };
  }
  const pick233 = candidates.find((c) => c.groupId === '233' || c.itag === '233');
  if (pick233) {
    return { url: pick233.url, itag: '233', bitrateKbps: 48, codec: 'AAC' };
  }
  const last = candidates[candidates.length - 1];
  if (last) {
    return { url: last.url, itag: last.itag, bitrateKbps: null, codec: 'AAC' };
  }
  return { url: masterUrl, itag: null, bitrateKbps: null, codec: 'AAC' };
}

/** The codec under its usual name rather than its RFC 6381 string (the phone's codecLabel). */
function codecName(codec: string | null): string | null {
  if (!codec) return null;
  if (codec.startsWith('opus')) return 'Opus';
  if (codec.startsWith('mp4a')) return 'AAC';
  if (codec.startsWith('ec-3')) return 'E-AC-3';
  if (codec.startsWith('ac-3')) return 'AC-3';
  return codec.toUpperCase();
}

/** Matches SABR streamerContext clientInfo to the player client that minted the URL. */
export function sabrClientInfo(client: PlayerClientName, yt: Innertube) {
  const sessionClient = yt.session.context.client;
  switch (client) {
    case 'VISIONOS':
      return {
        clientName: parseInt(Constants.CLIENT_NAME_IDS.VISIONOS),
        clientVersion: Constants.CLIENTS.VISIONOS.VERSION,
        osName: Constants.CLIENTS.VISIONOS.OS_NAME,
        osVersion: Constants.CLIENTS.VISIONOS.OS_VERSION,
      };
    case 'ANDROID_VR':
      return {
        clientName: parseInt(Constants.CLIENT_NAME_IDS.ANDROID_VR),
        clientVersion: Constants.CLIENTS.ANDROID_VR.VERSION,
        osName: 'Android',
        osVersion: '12L',
      };
    case 'IOS':
      return {
        clientName: parseInt(Constants.CLIENT_NAME_IDS.iOS),
        clientVersion: Constants.CLIENTS.IOS.VERSION,
        osName: Constants.CLIENTS.IOS.OS_NAME,
        osVersion: Constants.CLIENTS.IOS.OS_VERSION,
      };
    case 'ANDROID':
      return {
        clientName: parseInt(Constants.CLIENT_NAME_IDS.ANDROID),
        clientVersion: Constants.CLIENTS.ANDROID.VERSION,
        osName: 'Android',
        osVersion: '16',
      };
    case 'YTMUSIC':
      return {
        clientName: parseInt(Constants.CLIENT_NAME_IDS.WEB_REMIX),
        clientVersion: Constants.CLIENTS.YTMUSIC.VERSION,
        osName: sessionClient.osName,
        osVersion: sessionClient.osVersion,
      };
    case 'MWEB':
      return {
        clientName: parseInt(Constants.CLIENT_NAME_IDS.MWEB),
        clientVersion: Constants.CLIENTS.MWEB.VERSION,
        osName: sessionClient.osName,
        osVersion: sessionClient.osVersion,
      };
    case 'WEB':
    default:
      return {
        clientName: parseInt(Constants.CLIENT_NAME_IDS.WEB),
        clientVersion: sessionClient.clientVersion,
        osName: sessionClient.osName,
        osVersion: sessionClient.osVersion,
      };
  }
}

/** Whether the response carries audio URLs to fetch directly (VISIONOS does; the web clients only offer SABR). */
function hasDirectAudio(info: YT.VideoInfo): boolean {
  return !!info.streaming_data?.adaptive_formats.some((f) => f.has_audio && !f.has_video && (f.url || f.signature_cipher || f.cipher));
}

function hasDirectVideo(info: YT.VideoInfo): boolean {
  return !!info.streaming_data?.adaptive_formats.some((f) => f.has_video && !f.has_audio && (f.url || f.signature_cipher || f.cipher));
}

function sabrUsesWebPo(client: PlayerClientName): boolean {
  return client === 'VISIONOS' || usesWebPo(client);
}

function bufferedAheadSec(audio: HTMLAudioElement): number {
  const now = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  for (let i = 0; i < audio.buffered.length; i++) {
    const start = audio.buffered.start(i);
    const end = audio.buffered.end(i);
    if (now >= start - 0.1 && now <= end) {
      return Math.max(0, end - now);
    }
  }
  return 0;
}

function bufferedEndSec(audio: HTMLAudioElement): number {
  const now = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  for (let i = 0; i < audio.buffered.length; i++) {
    const start = audio.buffered.start(i);
    const end = audio.buffered.end(i);
    if (now >= start - 0.1 && now <= end) {
      return end;
    }
  }
  return 0;
}

function isEmptyOrAbortedUmpError(error: shaka.util.Error): boolean {
  return (
    error.code === shaka.util.Error.Code.HTTP_ERROR &&
    (error.data?.[0] === 'Empty response with no redirect information' ||
      error.data?.[0] === 'UMP stream processing was aborted but did not produce a result.')
  );
}

function isAttestationShakaError(error: shaka.util.Error): boolean {
  return (
    error.code === shaka.util.Error.Code.HTTP_ERROR &&
    (error.data?.[0] === 'Server streaming error' || error.data?.[0] === 'Stream attestation required')
  );
}

function isAttestationError(error: unknown): error is shaka.util.Error {
  return error instanceof shaka.util.Error && isAttestationShakaError(error);
}

/** googlevideo saying no to this client, as opposed to pacing or a network blip. */
function isRefusal(error: shaka.util.Error): boolean {
  const status = error.data?.[1];
  if (error.code === shaka.util.Error.Code.BAD_HTTP_STATUS && (status === 401 || status === 403)) return true;
  return isAttestationShakaError(error);
}

function isRefusalError(error: unknown): boolean {
  return error instanceof shaka.util.Error && isRefusal(error);
}

/** Diagnostic summary for logs only; never includes loopback URLs, tokens, or signatures. */
export function describePlaybackError(error: unknown): string {
  if (error instanceof shaka.util.Error) {
    const detail = error.data?.[1];
    const status = typeof detail === 'number' ? ` HTTP ${detail}` : detail instanceof Error ? ` (${detail.message})` : '';
    const uri = typeof error.data?.[0] === 'string' ? ` [${sanitizePlaybackUri(error.data[0])}]` : '';
    return `Shaka ${error.code}${status}${uri}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeUiErrorMessage(message);
}

/** User-facing error copy without internal Shaka codes, loopback URLs, or proxy tokens. */
export function formatPlaybackError(error: unknown): string {
  if (error instanceof UnplayableError) return error.message;
  if (error instanceof shaka.util.Error) {
    const detail = error.data?.[1];
    if (error.code === shaka.util.Error.Code.BAD_HTTP_STATUS && (detail === 401 || detail === 403)) {
      return `Stream blocked (HTTP ${detail})`;
    }
    if (error.code === shaka.util.Error.Code.TIMEOUT) {
      return 'Stream timed out';
    }
    if (error.code === shaka.util.Error.Code.HTTP_ERROR) {
      if (error.data?.[0] === 'Server streaming error' || error.data?.[0] === 'Stream attestation required') {
        return 'Stream verification failed';
      }
      if (error.data?.[0] === 'Empty response with no redirect information') return 'Empty stream response';
      if (error.data?.[0] === 'UMP stream processing was aborted but did not produce a result.') return 'Stream interrupted';
      return 'Stream connection failed';
    }
    return 'Could not play this track';
  }
  return sanitizeUiErrorMessage(error instanceof Error ? error.message : String(error));
}

function describe(error: unknown): string {
  return describePlaybackError(error);
}
