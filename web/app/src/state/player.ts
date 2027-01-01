import type { LoaderCallbacks, LoaderConfiguration, LoaderContext } from 'hls.js';
import type { DetectedExtension } from '@bitchord/shared/bridge';
import { create } from 'zustand';
import type { Track } from '@/data/music/types';
import { isBitPerfectBypassActive, isExclusiveOutputMode } from '@/desktop/bitPerfectMode';
import {
  desktopApi,
  isTauriDesktop,
  proxyUrl,
  type AudioDeviceInfo,
  type AudioSettings,
  type BitPerfectStatus,
  type NativePlaybackSnapshot,
  type RemoteTrackItem,
} from '@/desktop/tauriBridge';
import {
  candidateToTrack,
  getBackupCandidateByVideoId,
  parseBackupTrackVideoId,
} from '@/data/music/backupCatalog';
import {
  clearPrefetchedSources,
  extensionForResolvedStream,
  getPrefetchedSource,
  listEligibleSourceIds,
  prefetchUpcomingSources,
  resolveBackupPlaybackSource,
  resolveCandidatePlaybackSource,
  resolveReplacementSource,
  type ReplacementResolveOptions,
  type ResolvedPlaybackSource,
} from '@/playback/sourceResolver';
import { sanitizeUiErrorMessage } from '@/playback/errorSanitizer';
import { useSources } from '@/state/sources';
import { DESKTOP_AUDIO_DEVICES_KEY } from '@/desktop/useDesktopAudioDevices';
import { extensionQueryKey } from '@/extension/useExtension';
import { artworkAtPixels } from '@/lib/artwork';
import { queryClient } from '@/lib/queryClient';
import { artistLine } from '@/playback/queue/builder';
import { gatherCandidates } from '@/playback/recommend/candidateSources';
import { selectSmartQueue, type SonicHint } from '@/playback/recommend/ranker';
import { buildTasteProfile } from '@/playback/recommend/tasteProfile';
import {
  AUTOPLAY_MODE_CHOICES,
  DEFAULT_AUTOPLAY_MODE,
  extractArtistKeys,
  normalizeAutoplayMode,
  tasteStore,
  type AutoplayMode,
} from '@/playback/recommend/tasteStore';
import {
  applyJump,
  asEntry,
  BACK_RESTARTS_AFTER_SEC,
  buildContextQueue,
  buildOneOffQueue,
  moveUpcomingEntry,
  playedUserQueueIndices,
  sectionedOrder,
  shuffledStartingOrder,
  shuffledUpcomingOrder,
  upcomingUserQueueIndices,
  userQueueInsertionIndex,
  type QueueEntry,
  type QueueSection,
  type QueueSource,
} from '@/playback/queue/timeline';
import { trackLog } from '@/playback/trackLog';
import { DEFAULT_EQ_CONFIG, type EqConfig } from '@/playback/webAudioEq';
import type { LoadedTrack, StreamStats, YouTubeEngine } from '@/playback/youtube/engine';
import type { AutomixGraph, AutoDJSnapshot } from '@/playback/automix';

export interface NowPlaying {
  videoId: string;
  title: string;
  artist: string;
  /** Largest available; size it for display with sizedArtwork(). */
  artworkUrl: string | null;
  durationSec: number;
  isLive?: boolean;
  /** "251 opus 140kbps via VISIONOS", once known; for the debug panel. */
  streamInfo: string | null;
  /** The audio stream field by field, once known; for stats for nerds. */
  stream: (StreamStats & { client: string }) | null;
}

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'error';
export type RepeatMode = 'off' | 'all' | 'one';

/** Crossfade lengths offered, in seconds; 0 is off. */
export const CROSSFADE_CHOICES = [0, 3, 6, 9, 12] as const;

/** AutoPlay queued-ahead counts offered in Playback settings. */
export const AUTOPLAY_QUEUE_SIZE_CHOICES = [5, 10, 15, 20, 25, 30, 50] as const;
export const DEFAULT_AUTOPLAY_QUEUE_SIZE = 20;
const MIN_AUTOPLAY_QUEUE_SIZE = 5;
const MAX_AUTOPLAY_QUEUE_SIZE = 50;

export {
  AUTOPLAY_MODE_CHOICES,
  DEFAULT_AUTOPLAY_MODE,
  normalizeAutoplayMode,
  type AutoplayMode,
};

/** Validates and clamps a persisted or user-selected AutoPlay upcoming queue count. */
export function normalizeAutoplayQueueSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_AUTOPLAY_QUEUE_SIZE;
  return Math.min(MAX_AUTOPLAY_QUEUE_SIZE, Math.max(MIN_AUTOPLAY_QUEUE_SIZE, Math.round(value)));
}

export type OutputPrecision = 'pcm16' | 'float32';
export type StreamingQuality = 'lossless' | 'high' | 'normal';
export type AutomixPerformance = 'low' | 'balanced' | 'high';

interface Settings {
  shuffle: boolean;
  repeat: RepeatMode;
  /** Keep playing similar music (YouTube Music radio) when the queue runs out. */
  autoplay: boolean;
  /** How aggressively AutoPlay leans toward familiar favorites vs fresh discovery. */
  autoplayMode: AutoplayMode;
  /** Maximum number of AutoPlay tracks kept queued ahead of the current track. */
  autoplayQueueSize: number;
  volume: number;
  muted: boolean;
  crossfadeSec: number;
  /** AutoMix: beat-matched, phrase-aligned DJ blends between tracks (playback/automix). Overrides crossfadeSec. */
  automix: boolean;
  /** AutoMix's blend length, in bars: a maximum, shortened for weak beat grids. */
  automixBars: number;
  automixPerformance: AutomixPerformance;
  /** Stats for nerds: the stream's codec, bitrate and sample rate, and what Automix is doing, under the artist. */
  showNerdStats: boolean;
  /** Playback speed multiplier (0.5x to 2.0x). */
  playbackRate: number;
  /** 10-slot Web Audio & native Rust equalizer configuration. */
  eq: EqConfig;
  balance: number;
  outputPrecision: OutputPrecision;
  preferUsbDac: boolean;
  loudnessNormalization: boolean;
  skipSilence: boolean;
  spatialAudio: boolean;
  directSourceStream: boolean;
  streamingQuality: StreamingQuality;
}

export interface NativePlayheadState {
  trackId?: string | null;
  positionSec: number;
  durationSec: number;
  playbackRate: number;
  updatedAtMs: number;
  paused: boolean;
}

interface PlayerState extends Settings {
  /** The whole timeline: what played, what plays, what's next (playback/queue/timeline.ts). */
  queue: QueueEntry[];
  /** The playing entry in [queue]; -1 when nothing is loaded. */
  index: number;
  nowPlaying: NowPlaying | null;
  status: PlayerStatus;
  error: string | null;
  /** Bumped whenever the audio element in front changes (crossfade swaps them). */
  deck: number;
  /** AutoMix's loop, while it runs: what it plans and when. */
  automixState: AutoDJSnapshot | null;
  /** A loop mix is playing from its decks: read the position from getPlayhead(), not the element. */
  mixing: boolean;
  sleepTimerEndMs: number | null;
  sleepAfterTrack: boolean;
  desktopOutputMode: AudioSettings['outputMode'];
  bitPerfectStatus: BitPerfectStatus | null;
  nativeActive: boolean;
  nativePlayhead: NativePlayheadState | null;
  registerLocalTracks: (tracks: { id: string; filePath: string; codec?: string }[]) => void;
  registerRemoteTracks: (tracks: RemoteTrackItem[]) => void;

  /** Plays [tracks] as the context (an album, a playlist), from [startIndex]. */
  playTracks: (tracks: Track[], startIndex: number, source: QueueSource) => void;
  /** Plays one song on its own (search, home); AutoPlay carries on after it. */
  playTrack: (track: Track, source: QueueSource) => void;
  /** Plays a bare video id (the Debug page). */
  playVideo: (videoId: string, hint?: Partial<Omit<NowPlaying, 'videoId'>>) => Promise<void>;
  playNext: (tracks: Track[], source?: QueueSource | null) => void;
  addToQueue: (tracks: Track[], source?: QueueSource | null) => void;
  /** Tapping a row in Up Next (QueueTimeline.computeJumpOrder). */
  jumpTo: (index: number) => void;
  removeAt: (index: number) => void;
  /** Moves an upcoming row; both indices are into [queue] and after the playing one. */
  move: (from: number, to: number, targetSection?: QueueSection) => void;
  /** "Clear": the upcoming hand-queued tracks. The album or playlist and AutoPlay stay. */
  clearUpNext: () => void;
  next: () => void;
  previous: () => void;
  togglePlay: () => void;
  seek: (seconds: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  setAutoplay: (on: boolean) => void;
  setAutoplayMode: (mode: AutoplayMode) => void;
  setAutoplayQueueSize: (size: number) => void;
  refreshAutoplay: () => void;
  dislikeAutoplayTrack: (at: number) => void;
  resetRecommendationMemory: () => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  setCrossfade: (seconds: number) => void;
  setAutomix: (on: boolean) => void;
  setAutomixBars: (bars: number) => void;
  setAutomixPerformance: (perf: AutomixPerformance) => void;
  setShowNerdStats: (on: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  setSleepTimer: (option: number | 'track' | null) => void;
  setEq: (patch: Partial<EqConfig>) => void;
  setBalance: (balance: number) => void;
  setOutputPrecision: (precision: OutputPrecision) => void;
  setPreferUsbDac: (on: boolean) => void;
  setLoudnessNormalization: (on: boolean) => void;
  setSkipSilence: (on: boolean) => void;
  setSpatialAudio: (on: boolean) => void;
  setDirectSourceStream: (on: boolean) => void;
  setStreamingQuality: (quality: StreamingQuality) => void;
}

const SETTINGS_KEY = 'bitchord:player';
const SESSION_KEY = 'bitchord:playback-session';
const MAX_PERSISTED_QUEUE = 100;
const SESSION_SAVE_DEBOUNCE_MS = 400;
const SESSION_PLAYING_TICK_MS = 5000;

const DEFAULT_SETTINGS: Settings = {
  shuffle: false,
  repeat: 'off',
  autoplay: true,
  autoplayMode: DEFAULT_AUTOPLAY_MODE,
  autoplayQueueSize: DEFAULT_AUTOPLAY_QUEUE_SIZE,
  volume: 1,
  muted: false,
  crossfadeSec: 0,
  automix: false,
  automixBars: 16,
  automixPerformance: 'balanced',
  showNerdStats: false,
  playbackRate: 1,
  eq: DEFAULT_EQ_CONFIG,
  balance: 0,
  outputPrecision: 'float32',
  preferUsbDac: false,
  loudnessNormalization: true,
  skipSilence: false,
  spatialAudio: false,
  directSourceStream: false,
  streamingQuality: 'lossless',
};

interface PersistedSettings extends Partial<Settings> {
  directSourceStreamMigratedV2?: boolean;
  preferUsbDacDefaultOffV2?: boolean;
}

function loadSettings(): Settings {
  try {
    const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as PersistedSettings;
    const migratedDirect = parsed.directSourceStreamMigratedV2
      ? (parsed.directSourceStream ?? false)
      : false;
    const migratedPreferUsb = parsed.preferUsbDacDefaultOffV2
      ? (parsed.preferUsbDac ?? false)
      : false;
    const resolved: Settings = {
      ...DEFAULT_SETTINGS,
      ...parsed,
      autoplayMode: normalizeAutoplayMode(parsed.autoplayMode),
      autoplayQueueSize: normalizeAutoplayQueueSize(parsed.autoplayQueueSize),
      directSourceStream: migratedDirect,
      preferUsbDac: migratedPreferUsb,
      eq: { ...DEFAULT_EQ_CONFIG, ...(parsed.eq ?? {}) },
    };
    if (
      (!parsed.directSourceStreamMigratedV2 || !parsed.preferUsbDacDefaultOffV2) &&
      localStorage.getItem(SETTINGS_KEY) !== null
    ) {
      saveSettings(resolved);
    }
    return resolved;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(state: Settings) {
  const {
    shuffle,
    repeat,
    autoplay,
    autoplayMode,
    autoplayQueueSize,
    volume,
    muted,
    crossfadeSec,
    automix,
    automixBars,
    automixPerformance,
    showNerdStats,
    playbackRate,
    eq,
    balance,
    outputPrecision,
    preferUsbDac,
    loudnessNormalization,
    skipSilence,
    spatialAudio,
    directSourceStream,
    streamingQuality,
  } = state;
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      shuffle,
      repeat,
      autoplay,
      autoplayMode,
      autoplayQueueSize,
      volume,
      muted,
      crossfadeSec,
      automix,
      automixBars,
      automixPerformance,
      showNerdStats,
      playbackRate,
      eq,
      balance,
      outputPrecision,
      preferUsbDac,
      preferUsbDacDefaultOffV2: true,
      loudnessNormalization,
      skipSilence,
      spatialAudio,
      directSourceStream,
      directSourceStreamMigratedV2: true,
      streamingQuality,
    }),
  );
}

interface PersistedPlaybackSession {
  version: 1;
  queue: QueueEntry[];
  index: number;
  nowPlaying: NowPlaying | null;
  positionSec: number;
  updatedAtMs: number;
}

function sanitizePersistedSession(
  raw: unknown,
): { queue: QueueEntry[]; index: number; nowPlaying: NowPlaying | null; positionSec: number } {
  if (!raw || typeof raw !== 'object') {
    return { queue: [], index: -1, nowPlaying: null, positionSec: 0 };
  }
  const obj = raw as Partial<PersistedPlaybackSession>;
  if (!Array.isArray(obj.queue) || obj.queue.length === 0) {
    return { queue: [], index: -1, nowPlaying: null, positionSec: 0 };
  }
  const validQueue = obj.queue.filter(
    (entry): entry is QueueEntry =>
      Boolean(
        entry &&
          typeof entry === 'object' &&
          typeof entry.entryId === 'string' &&
          entry.track &&
          typeof entry.track.videoId === 'string' &&
          typeof entry.track.title === 'string',
      ),
  );
  if (!validQueue.length || typeof obj.index !== 'number' || obj.index < 0 || obj.index >= validQueue.length) {
    return { queue: [], index: -1, nowPlaying: null, positionSec: 0 };
  }
  const activeEntry = validQueue[obj.index]!;
  const pos =
    typeof obj.positionSec === 'number' && Number.isFinite(obj.positionSec) && obj.positionSec > 0
      ? obj.positionSec
      : 0;
  const savedNp = obj.nowPlaying;
  const restoredNp: NowPlaying =
    savedNp && savedNp.videoId === activeEntry.track.videoId
      ? {
          videoId: activeEntry.track.videoId,
          title: savedNp.title || activeEntry.track.title,
          artist:
            savedNp.artist ||
            activeEntry.track.artists.map((a) => a.name).join(', '),
          artworkUrl: savedNp.artworkUrl ?? activeEntry.track.thumbnail ?? null,
          durationSec:
            typeof savedNp.durationSec === 'number' && savedNp.durationSec > 0
              ? savedNp.durationSec
              : (activeEntry.track.durationSec ?? 0),
          streamInfo: null,
          stream: null,
        }
      : hintOf(activeEntry.track);
  const boundedPos =
    restoredNp.durationSec > 0 ? Math.min(pos, restoredNp.durationSec) : pos;

  return {
    queue: validQueue,
    index: obj.index,
    nowPlaying: restoredNp,
    positionSec: boundedPos,
  };
}

function loadPlaybackSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return { queue: [] as QueueEntry[], index: -1, nowPlaying: null as NowPlaying | null, positionSec: 0 };
    return sanitizePersistedSession(JSON.parse(raw));
  } catch {
    return { queue: [] as QueueEntry[], index: -1, nowPlaying: null as NowPlaying | null, positionSec: 0 };
  }
}

// ---- Decks: two engines, so a crossfade can play the next track under this one ------------

interface Deck {
  engine: YouTubeEngine;
  audio: HTMLAudioElement;
  /** The crossfade's share of the volume, 0 to 1. */
  gain: number;
  loadedTrackId: string | null;
  directUrlActive: boolean;
  hls?: import('hls.js').default | null;
  shaka?: import('shaka-player/dist/shaka-player.compiled').default.Player | null;
  stallTimer?: number;
  stallStartPos?: number;
}

const STALL_RECOVERY_MS = 12_000;
const MAX_CONSECUTIVE_AUTO_SKIPS = 3;

let decks: Deck[] | null = null;
let decksPromise: Promise<Deck[]> | null = null;
let active = 0;
let pendingStartSec = 0;
let activeUpgradeCancel: (() => void) | null = null;
let consecutiveAutoFailures = 0;
const fatalBackupAttempted = new Set<string>();
const elementRecoveryAttempted = new Set<string>();
const prematureEndedRecoveryAttempted = new Set<string>();
const stallRecoveryAttempted = new Set<string>();

function isYouTubeQueueTrack(videoId: string): boolean {
  return (
    !videoId.startsWith('local:') &&
    !videoId.startsWith('webdav:') &&
    !videoId.startsWith('smb:') &&
    !videoId.startsWith('backup:')
  );
}

function clearDeckStallTimer(deck: Deck) {
  if (deck.stallTimer) {
    window.clearTimeout(deck.stallTimer);
    deck.stallTimer = undefined;
  }
  deck.stallStartPos = undefined;
}

function cancelQualityUpgrade() {
  if (!activeUpgradeCancel) return;
  const cancel = activeUpgradeCancel;
  activeUpgradeCancel = null;
  cancel();
}

function silenceDeck(deck: Deck) {
  clearDeckStallTimer(deck);
  deck.loadedTrackId = null;
  deck.audio.pause();
  if (deck.hls) {
    deck.hls.destroy();
    deck.hls = null;
  }
  if (deck.shaka) {
    const oldShaka = deck.shaka;
    deck.shaka = null;
    void oldShaka.destroy().catch(() => {});
  }
  void deck.engine.stop().catch(() => {});
  if (deck.directUrlActive) {
    deck.audio.removeAttribute('src');
    deck.audio.load();
    deck.directUrlActive = false;
  }
}

function isHlsStream(
  url: string,
  mimeType?: string | null,
  format?: string | null,
  transport?: string | null,
): boolean {
  const tr = transport?.trim().toLowerCase() ?? '';
  if (tr === 'hls') return true;
  if (tr === 'dash') return false;
  const mime = mimeType?.toLowerCase() ?? '';
  const fmt = format?.trim().toLowerCase() ?? '';
  return mime.includes('mpegurl') || fmt === 'hls' || /\.m3u8(\?|$)/i.test(url);
}

export function isDashStream(
  url: string,
  mimeType?: string | null,
  format?: string | null,
  transport?: string | null,
): boolean {
  const tr = transport?.trim().toLowerCase() ?? '';
  if (tr === 'dash') return true;
  if (tr === 'hls') return false;
  const mime = mimeType?.toLowerCase() ?? '';
  const fmt = format?.trim().toLowerCase() ?? '';
  return mime.includes('dash+xml') || fmt === 'dash' || /\.mpd(\?|$)/i.test(url);
}

async function attachAudioSource(
  deck: Deck,
  url: string,
  opts?: {
    mimeType?: string | null;
    format?: string | null;
    transport?: string | null;
    originalUrl?: string | null;
  },
): Promise<void> {
  if (deck.hls) {
    deck.hls.destroy();
    deck.hls = null;
  }
  if (deck.shaka) {
    const oldShaka = deck.shaka;
    deck.shaka = null;
    await oldShaka.destroy().catch(() => {});
  }
  const rawForCheck = opts?.originalUrl || url;
  if (isDashStream(rawForCheck, opts?.mimeType, opts?.format, opts?.transport)) {
    const { default: shaka } = await import('shaka-player/dist/shaka-player.compiled');
    shaka.polyfill.installAll();
    const shakaPlayer = new shaka.Player();
    await shakaPlayer.attach(deck.audio);
    shakaPlayer.configure({
      abr: { enabled: true },
      streaming: { bufferingGoal: 20, rebufferingGoal: 2 },
    });
    shakaPlayer.getNetworkingEngine()?.registerRequestFilter((_type, request) => {
      request.uris = request.uris.map((u) => {
        if (u.startsWith('http://127.0.0.1:') || u.startsWith('http://localhost:')) return u;
        return proxyUrl(u);
      });
    });
    deck.shaka = shakaPlayer;
    try {
      await shakaPlayer.load(url);
    } catch (err) {
      if (deck.shaka === shakaPlayer) deck.shaka = null;
      await shakaPlayer.destroy().catch(() => {});
      throw err;
    }
    return;
  }

  if (!isHlsStream(rawForCheck, opts?.mimeType, opts?.format, opts?.transport)) {
    deck.audio.src = url;
    return;
  }

  const { default: Hls } = await import('hls.js');
  if (!Hls.isSupported()) {
    deck.audio.src = url;
    return;
  }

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
    loader: ProxiedHlsLoader as unknown as typeof Hls.DefaultConfig.loader,
  });
  deck.hls = hls;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) {
        hls.destroy();
        if (deck.hls === hls) deck.hls = null;
        reject(err);
      } else {
        resolve();
      }
    };
    hls.once(Hls.Events.MANIFEST_PARSED, () => finish());
    hls.on(Hls.Events.ERROR, (_ev, data) => {
      if (!data.fatal) return;
      if (!settled) {
        finish(new Error(`HLS load failed (${data.details})`));
        return;
      }
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        hls.startLoad();
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
      } else {
        deck.audio.dispatchEvent(new Event('error'));
      }
    });
    hls.attachMedia(deck.audio);
    hls.loadSource(url);
  });
}

/** The audio element in front, if playback has started at least once. */
export function getAudio(): HTMLAudioElement | null {
  return decks?.[active]?.audio ?? null;
}

/** The active audio element's current source URL, if one is loaded. */
export function getActiveAudioSrc(): string | null {
  return getAudio()?.currentSrc || null;
}

/** Connects a temporary read-only AnalyserNode to the master bus for live chord detection. */
export function tapMasterAnalyser(): { ctx: AudioContext; node: AnalyserNode; release: () => void } | null {
  const activeGraph = graph;
  if (!activeGraph) return null;
  const node = activeGraph.ctx.createAnalyser();
  node.fftSize = 8192;
  node.smoothingTimeConstant = 0.72;
  activeGraph.master.connect(node);
  let released = false;
  return {
    ctx: activeGraph.ctx,
    node,
    release: () => {
      if (released) return;
      released = true;
      try {
        activeGraph.master.disconnect(node);
      } catch {
        // Already disconnected during graph teardown.
      }
    },
  };
}

export interface CastHooks {
  isConnected(): boolean;
  getPlayhead(): { sec: number; paused: boolean } | null;
  loadTrack(opts: {
    trackId: string;
    title: string;
    artist: string;
    album: string | null;
    artworkUrl: string | null;
    durationSec: number;
    startSec: number;
    autoplay: boolean;
  }): Promise<void>;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
}

let castHooks: CastHooks | null = null;
export function setCastHooks(hooks: CastHooks | null): void {
  castHooks = hooks;
}

/** Where the song in front is, in seconds, and whether it's moving. */
export function getPlayhead(): { sec: number; paused: boolean } | null {
  if (castHooks?.isConnected()) {
    return castHooks.getPlayhead();
  }
  const { mixing, nowPlaying, status, nativeActive, nativePlayhead } = usePlayer.getState();
  if (!nowPlaying) return null;
  if (status === 'loading') {
    return { sec: pendingStartSec, paused: true };
  }
  if (nativeActive && nativePlayhead) {
    if (nativePlayhead.trackId && nativePlayhead.trackId !== nowPlaying.videoId) {
      return { sec: pendingStartSec, paused: true };
    }
    const elapsed = nativePlayhead.paused
      ? 0
      : ((performance.now() - nativePlayhead.updatedAtMs) / 1000) * nativePlayhead.playbackRate;
    const sec = Math.max(
      0,
      Math.min(nativePlayhead.durationSec || Number.MAX_SAFE_INTEGER, nativePlayhead.positionSec + elapsed),
    );
    return { sec, paused: nativePlayhead.paused };
  }
  if (mixing && graph) {
    const sec = graph.dj.mixPlayhead(nowPlaying.videoId);
    if (sec !== null) return { sec, paused: false };
  }
  const front = decks?.[active];
  if (!front || front.loadedTrackId !== nowPlaying.videoId) {
    if (restoredPositionSec !== null) {
      return { sec: restoredPositionSec, paused: true };
    }
    return { sec: pendingStartSec, paused: true };
  }
  return { sec: front.audio.currentTime, paused: front.audio.paused };
}

export function getAudioContextSampleRate(): number | null {
  return graph?.ctx.sampleRate ?? null;
}

const localTrackMeta = new Map<string, { filePath: string; codec?: string }>();
const remoteTrackMeta = new Map<
  string,
  { proxyUrl: string; proxyKey: string; codec: string; fileName: string; sourceKind: 'webdav' | 'smb' }
>();
let localHandoffInFlight = false;

function extensionFromName(name: string | null | undefined): string | null {
  if (!name) return null;
  const clean = name.split(/[?#]/)[0] ?? name;
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = clean.slice(dot + 1).trim().toLowerCase();
  return ext || null;
}

function getActiveOutputDevice(settings: AudioSettings | null): AudioDeviceInfo | null {
  const devices = queryClient.getQueryData<AudioDeviceInfo[]>(DESKTOP_AUDIO_DEVICES_KEY) ?? [];
  if (!devices.length) return null;
  if (settings?.deviceId) {
    return devices.find((d) => d.id === settings.deviceId) ?? null;
  }
  return devices.find((d) => d.isDefault) ?? devices[0] ?? null;
}

function getCachedAudioSettings(): AudioSettings | null {
  return queryClient.getQueryData<NativePlaybackSnapshot>(['desktop', 'audio', 'snapshot'])?.settings ?? null;
}

function bitPerfectBypassActive(explicitSettings?: AudioSettings | null): boolean {
  const mode =
    explicitSettings?.outputMode ??
    getCachedAudioSettings()?.outputMode ??
    usePlayer.getState().desktopOutputMode;
  return isBitPerfectBypassActive({ outputMode: mode }, usePlayer.getState().bitPerfectStatus);
}

function applyEffectivePlaybackRate(explicitSettings?: AudioSettings | null) {
  const rate = bitPerfectBypassActive(explicitSettings) ? 1 : usePlayer.getState().playbackRate;
  for (const d of decks ?? []) {
    d.audio.playbackRate = rate;
    d.audio.preservesPitch = true;
  }
}

async function resolveDesktopAudioSettings(): Promise<AudioSettings | null> {
  if (!isTauriDesktop()) return null;
  const cached = getCachedAudioSettings();
  if (cached) return cached;
  const snap = await desktopApi.audioSnapshot().catch(() => null);
  if (snap) {
    queryClient.setQueryData(['desktop', 'audio', 'snapshot'], snap);
    usePlayer.setState({
      bitPerfectStatus: snap.bitPerfect,
      desktopOutputMode: snap.settings.outputMode,
    });
  }
  return snap?.settings ?? null;
}

function desktopTapWanted(settings: AudioSettings | null = getCachedAudioSettings()): boolean {
  if (!isTauriDesktop() || !settings) return false;
  return settings.deviceId !== null || settings.outputMode !== 'shared';
}

export async function syncDesktopOutputRoute(explicitSettings?: AudioSettings): Promise<void> {
  if (!isTauriDesktop()) return;
  const settings = explicitSettings ?? (await resolveDesktopAudioSettings());
  if (settings) {
    usePlayer.setState({ desktopOutputMode: settings.outputMode });
  }

  const bypass = bitPerfectBypassActive(settings);
  if (bypass) {
    cancelCrossfade();
    graph?.dj.stop();
  }
  applyEffectivePlaybackRate(settings);
  applyCurrentDsp(graph, settings);
  applyVolumes();

  const state = usePlayer.getState();
  const entry = state.queue[state.index];
  const isDirectRoutedTrack =
    !!entry &&
    (entry.track.videoId.startsWith('local:') ||
      entry.track.videoId.startsWith('webdav:') ||
      entry.track.videoId.startsWith('smb:')) &&
    state.nowPlaying?.videoId === entry.track.videoId;
  const isLoaded =
    state.status === 'playing' || state.status === 'paused' || state.status === 'buffering';
  const exclusive = isExclusiveOutputMode(settings?.outputMode);
  if (
    isDirectRoutedTrack &&
    isLoaded &&
    !localHandoffInFlight &&
    ((exclusive && !state.nativeActive) || (!exclusive && state.nativeActive))
  ) {
    const resumeSec = getPlayhead()?.sec ?? 0;
    const wasPlaying = state.status === 'playing' || state.status === 'buffering';
    localHandoffInFlight = true;
    try {
      await startAt(state.index, { startSec: resumeSec, autoplay: wasPlaying });
    } finally {
      localHandoffInFlight = false;
    }
    return;
  }

  if (usePlayer.getState().nativeActive) return;

  const wantTap = desktopTapWanted(settings);
  if (!wantTap) {
    if (graph?.tap?.isEnabled) {
      await graph.tap.setRouting(false);
    }
    syncAutomix(settings);
    return;
  }

  if (!decks) return;
  const g = await ensureAutomix();
  if (!g) return;
  void g.ctx.resume();
  applyCurrentDsp(g, settings);
  applyVolumes();
  await g.tap?.setRouting(true);
  if (bypass) {
    g.dj.stop();
  } else {
    syncAutomix(settings);
  }
}

export function handleNativeTrackEnded(trackId: string): void {
  const state = usePlayer.getState();
  if (!state.nativeActive || state.nowPlaying?.videoId !== trackId) return;
  endedListeners.forEach((listener) => listener());
  void advance(true).then(intent);
}

export function syncNativePlayheadFromSnapshot(snap: NativePlaybackSnapshot): void {
  const state = usePlayer.getState();
  if (!state.nativeActive || !snap.active) return;
  if (snap.trackId && state.nowPlaying && snap.trackId !== state.nowPlaying.videoId) return;
  usePlayer.setState({
    bitPerfectStatus: snap.bitPerfect,
    desktopOutputMode: snap.settings.outputMode,
    nativePlayhead: {
      trackId: snap.trackId ?? state.nowPlaying?.videoId ?? null,
      positionSec: snap.positionSec,
      durationSec: snap.durationSec,
      playbackRate: isBitPerfectBypassActive(snap.settings, snap.bitPerfect) ? 1 : snap.playbackRate,
      updatedAtMs: performance.now(),
      paused: snap.status !== 'playing',
    },
  });
}

function applyCurrentDsp(g: AutomixGraph | null, explicitSettings?: AudioSettings | null) {
  if (!g) return;
  if (bitPerfectBypassActive(explicitSettings)) {
    g.eq.applyDsp({
      eq: DEFAULT_EQ_CONFIG,
      balance: 0,
      spatialAudio: false,
      loudnessNormalization: false,
    });
    return;
  }
  const s = usePlayer.getState();
  g.eq.applyDsp({
    eq: s.eq,
    balance: s.balance,
    spatialAudio: s.spatialAudio,
    loudnessNormalization: s.loudnessNormalization,
  });
}

function needsWebAudioGraph(explicitSettings?: AudioSettings | null): boolean {
  const tap = desktopTapWanted(explicitSettings);
  if (bitPerfectBypassActive(explicitSettings)) return tap;
  const s = usePlayer.getState();
  return s.automix || s.eq.enabled || s.spatialAudio || Math.abs(s.balance) > 0.01 || tap;
}
export function getMixBeat(): { phase: number | null } | null {
  return graph?.dj.mixBeat() ?? null;
}

function getDecks(): Promise<Deck[]> {
  decksPromise ??= (async () => {
    // Shaka, YouTube.js and googlevideo are the heavy part of the app; they
    // load on the first play, not with the page (prompt §3).
    const { YouTubeEngine } = await import('@/playback/youtube/engine');
    decks = [0, 1].map((n) => {
      const audio = new Audio();
      audio.preload = 'auto';
      // Media from another origin is silent inside an AudioContext unless it
      // is fetched with CORS (prompt §6, the Web Audio caveat).
      audio.crossOrigin = 'anonymous';
      const engine = new YouTubeEngine(audio);
      engine.shouldResumeOnRecover = () => {
        const st = usePlayer.getState().status;
        return st === 'playing' || st === 'buffering' || st === 'loading';
      };
      const deck: Deck = {
        engine,
        audio,
        gain: 1,
        loadedTrackId: null,
        directUrlActive: false,
        hls: null,
        shaka: null,
      };
      engine.onFatal = (videoId, message) => {
        if (decks?.[active] !== deck || deck.loadedTrackId !== videoId) return;
        const { index } = usePlayer.getState();
        const canBackup =
          isTauriDesktop() &&
          useSources.getState().backupFallbackEnabled &&
          !videoId.startsWith('backup:') &&
          !fatalBackupAttempted.has(videoId) &&
          index >= 0;
        if (canBackup) {
          if (fatalBackupAttempted.size > 64) fatalBackupAttempted.clear();
          fatalBackupAttempted.add(videoId);
          const resumeSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
          trackLog.w(`YouTube stream failed mid-track (${message}); switching to backup source`, videoId);
          void startAt(index, {
            startSec: resumeSec,
            autoplay: true,
            backupOnly: true,
            fallbackReason: sanitizeUiErrorMessage(message),
          });
          return;
        }
        trackLog.e(`stopped: ${message}`, videoId);
        usePlayer.setState({ status: 'error', error: sanitizeUiErrorMessage(message) });
      };
      engine.onRecovered = (track) => {
        if (decks?.[active] !== deck || deck.loadedTrackId !== track.videoId) return;
        // Keep YouTube Music's title and artist: without the queue's track the
        // video's own ("Doja Cat - Woman" by "dojacatVEVO") would replace them.
        const { queue, index } = usePlayer.getState();
        const entry = queue[index];
        applyTrack(track, entry?.track.videoId === track.videoId ? entry.track : undefined);
        if (!deck.audio.paused && !deck.audio.ended) {
          usePlayer.setState({ status: 'playing', error: null });
        }
      };
      bindElement(deck, n);
      return deck;
    });
    applyVolumes();
    // For browser-driven tests: the elements aren't in the DOM.
    if (import.meta.env.DEV) Object.defineProperty(window, '__bcAudio', { get: getAudio, configurable: true });
    return decks;
  })();
  return decksPromise;
}

function applyVolumes() {
  const { volume, muted, bitPerfectStatus } = usePlayer.getState();
  const bypassVolume = bitPerfectStatus?.active === true;
  const level = bypassVolume ? 1 : muted ? 0 : Math.min(1, Math.max(0, volume));
  if (graph) {
    // Routed through Web Audio: the elements stay at 1 and the graph carries volume and the fade.
    const now = graph.ctx.currentTime;
    graph.master.gain.setTargetAtTime(level, now, 0.015);
    (decks ?? []).forEach((deck, n) => {
      deck.audio.volume = 1;
      graph!.decks[n]!.fader.gain.setTargetAtTime(bypassVolume ? 1 : deck.gain, now, 0.015);
    });
    return;
  }
  for (const deck of decks ?? []) deck.audio.volume = level * (bypassVolume ? 1 : deck.gain);
}

// ---- AutoMix (playback/automix): the two decks routed through Web Audio, mixed like a DJ ----

let graph: AutomixGraph | null = null;
let graphPromise: Promise<AutomixGraph | null> | null = null;
/** The track AutoMix loaded on the back deck, for the handoff. */
let mixLoaded: { videoId: string; track: LoadedTrack } | null = null;
/**
 * A loop mix is running: the decks carry the sound and both elements are
 * paused or started by the mix, so their pause, waiting and ended events
 * aren't the user's and mustn't move the player.
 */
let holding = false;

/** Builds the Web Audio graph and the mix loop over the decks, once. */
function ensureAutomix(): Promise<AutomixGraph | null> {
  const all = decks;
  if (!all) return Promise.resolve(null);
  graphPromise ??= import('@/playback/automix').then(({ createAutomixGraph, analyzer }) => {
    const built = createAutomixGraph(
      all.map((d) => d.audio),
      (routed) => ({
        front: () => routed[active]!,
        back: () => routed[1 - active]!,
        current: () => {
          // A party doesn't mix: every member would blend on their own clock (the phone stops too).
          if (partyHooks?.inParty()) return null;
          const { queue, index, status, nativeActive } = usePlayer.getState();
          if (nativeActive || status !== 'playing') return null;
          const entry = queue[index];
          return entry ? queued(entry) : null;
        },
        next: () => {
          const plan = planNext(true);
          if (plan?.kind !== 'index') return null;
          const entry = plan.queue[plan.index];
          if (!entry || !isYouTubeQueueTrack(entry.track.videoId)) return null;
          return queued(entry);
        },
        loadBack: async (videoId) => {
          const back = all[1 - active]!;
          back.gain = 1;
          back.directUrlActive = false;
          back.loadedTrackId = null;
          applyVolumes();
          try {
            const track = await back.engine.load(videoId, { autoplay: false });
            back.loadedTrackId = videoId;
            mixLoaded = { videoId, track };
            return true;
          } catch (error) {
            if (!(error instanceof Error && error.name === 'SupersededError')) {
              trackLog.w(`automix couldn't load the next track: ${String(error)}`, videoId);
            }
            return false;
          }
        },
        handoff: automixHandoff,
        sungSpans,
        hold: (on) => {
          holding = on;
          usePlayer.setState(on ? { status: 'playing', mixing: true } : { mixing: false });
        },
        finished: () => {
          void all[1 - active]!.engine.stop().catch(() => {});
        },
      }),
      (snap) => usePlayer.setState({ automixState: snap }),
    );
    graph = built;
    built.ctx.addEventListener('statechange', () => {
      const st = usePlayer.getState().status;
      if (built.ctx.state === 'suspended' && (st === 'playing' || st === 'buffering')) {
        void built.ctx.resume().catch(() => {});
      }
    });
    applyCurrentDsp(built);
    applyVolumes();
    if (import.meta.env.DEV) Object.assign(window, { __bcAutomix: built, __bcAnalyzer: analyzer });
    return built;
  });
  return graphPromise;
}

function queued(entry: QueueEntry) {
  return { videoId: entry.track.videoId, title: entry.track.title, artist: artistNames(entry.track) };
}

/** How long the loop mix waits for a song's lyrics before planning from the vocal mask alone. */
const LYRICS_WAIT_MS = 8000;

/**
 * Where a queued song is sung, from its synced lyrics (the same lookup, and
 * cache, as the lyrics panel). Null when it has no synced lyrics or they
 * don't arrive in time; the loop mix then falls back on the vocal mask.
 */
async function sungSpans(videoId: string) {
  const { queue } = usePlayer.getState();
  const track = queue.find((e) => e.track.videoId === videoId)?.track;
  if (!track) return null;
  const [{ lookupLyrics }, { endMs, hasKnownEnd, isGap }, { sungSpansFromLines }] = await Promise.all([
    import('@/lyrics/repository'),
    import('@/lyrics/model'),
    import('@/playback/automix'),
  ]);
  const found = await Promise.race([
    lookupLyrics({
      videoId,
      title: track.title,
      artist: artistNames(track),
      durationMs: Math.round((track.durationSec ?? 0) * 1000),
      album: track.album?.name ?? null,
    }).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), LYRICS_WAIT_MS)),
  ]);
  if (!found?.synced) return null;
  return sungSpansFromLines(
    found.lines.map((l) => ({ timeMs: l.timeMs, endMs: hasKnownEnd(l) ? endMs(l) : null, blank: isGap(l) })),
  );
}

/** The blend's midpoint: the incoming track is the one playing now, as far as everything else knows. */
function automixHandoff() {
  if (!decks) return;
  const loaded = mixLoaded;
  mixLoaded = null;
  const before = usePlayer.getState();
  const prevEntry = before.queue[before.index];
  if (prevEntry) recordNaturalCompletion(prevEntry);
  const plan = planNext(true);
  const entry = plan?.kind === 'index' ? plan.queue[plan.index] : undefined;
  if (!plan || plan.kind !== 'index' || !entry || !loaded || entry.track.videoId !== loaded.videoId) {
    trackLog.w('automix handoff found the queue moved; playing on', loaded?.videoId ?? null);
    graph?.dj.cancel();
    return;
  }
  active = 1 - active;
  const incoming = decks[active]!;
  incoming.loadedTrackId = entry.track.videoId;
  if (!holding && incoming.audio.paused) {
    void incoming.audio.play().catch(() => {});
  }
  const nextStatus: PlayerStatus = holding || !incoming.audio.paused ? 'playing' : 'paused';
  usePlayer.setState((s) => ({ queue: plan.queue, index: plan.index, deck: s.deck + 1, status: nextStatus }));
  applyTrack(loaded.track, entry.track);
  afterTrackStarted();
  intent();
}

function syncAutomix(explicitSettings?: AudioSettings | null) {
  const bypass = bitPerfectBypassActive(explicitSettings);
  if (bypass) {
    cancelCrossfade();
  }
  if (!needsWebAudioGraph(explicitSettings)) {
    graph?.dj.stop();
    applyCurrentDsp(graph, explicitSettings);
    return;
  }
  void ensureAutomix().then((g) => {
    const state = usePlayer.getState();
    if (!g) return;
    void g.ctx.resume();
    applyCurrentDsp(g, explicitSettings);
    if (desktopTapWanted(explicitSettings) && !state.nativeActive) {
      void g.tap?.setRouting(true);
    } else if (g.tap?.isEnabled) {
      void g.tap.setRouting(false);
    }
    if (state.automix && !bitPerfectBypassActive(explicitSettings) && !state.nowPlaying?.isLive) {
      g.dj.transitionBars = state.automixBars;
      g.dj.start();
    } else {
      g.dj.stop();
    }
  });
}

function extensionReady(): boolean {
  const detected = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey);
  return !!detected?.info.capabilities.includes('yt');
}

const artistNames = (track: Track) => track.artists.map((a) => a.name).join(', ');

function hintOf(track: Track): NowPlaying {
  return {
    videoId: track.videoId,
    title: track.title,
    artist: artistNames(track),
    artworkUrl: track.thumbnail,
    durationSec: track.durationSec ?? 0,
    streamInfo: null,
    stream: null,
  };
}

// ---- Listen Together's two doors (playback/PartySync.kt) ----------------------------
//
// Every user action reports an intent through [partyHooks]; that is how the
// party hears about it. What the party does to this player goes through
// [partyPlayer] instead, which reports nothing, so a correction can never
// come back around as a control.

export interface PartyHooks {
  /** The user did something to playback, or the queue moved on by itself. */
  onIntent(): void;
  /** True when a resume must wait for the party's scheduled start (partySync starts it). */
  shouldDeferPlay(): boolean;
  /** A listener in a host-locked party: play/pause is theirs alone. True when handled. */
  onLockedTransport(playing: boolean): boolean;
  /** In a party, AutoPlay is the party's: one elected member tops up the shared queue. */
  inParty(): boolean;
}

let partyHooks: PartyHooks | null = null;
export function setPartyHooks(hooks: PartyHooks | null): void {
  partyHooks = hooks;
}
const intent = () => partyHooks?.onIntent();

// ---- Store ------------------------------------------------------------------------

/** Each load gets a number; an answer for an older one is dropped. */
let loadToken = 0;
/** Canonical positions of the queue before shuffle, for turning it off again. */
let canonical: Map<string, number> | null = null;
const initialSession = loadPlaybackSession();
let restoredPositionSec: number | null =
  initialSession.nowPlaying ? initialSession.positionSec : null;
let sessionSaveTimer = 0;

export function flushPlaybackSession(): void {
  if (sessionSaveTimer) {
    window.clearTimeout(sessionSaveTimer);
    sessionSaveTimer = 0;
  }
  if (partyHooks?.inParty()) return;
  try {
    const { queue, index, nowPlaying } = usePlayer.getState();
    if (!queue.length || index < 0 || !nowPlaying) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    let sliceStart = 0;
    let sliceEnd = queue.length;
    if (queue.length > MAX_PERSISTED_QUEUE) {
      sliceStart = Math.max(0, Math.min(index - 20, queue.length - MAX_PERSISTED_QUEUE));
      sliceEnd = sliceStart + MAX_PERSISTED_QUEUE;
    }
    const slicedQueue = queue.slice(sliceStart, sliceEnd);
    const savedIndex = index - sliceStart;
    const headSec = getPlayhead()?.sec;
    const positionSec =
      typeof headSec === 'number' && Number.isFinite(headSec) && headSec >= 0
        ? headSec
        : (restoredPositionSec ?? 0);

    const payload: PersistedPlaybackSession = {
      version: 1,
      queue: slicedQueue,
      index: savedIndex,
      nowPlaying,
      positionSec,
      updatedAtMs: Date.now(),
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(payload));
  } catch {
    // Storage unavailable or quota exceeded.
  }
}

function schedulePlaybackSessionSave(): void {
  if (sessionSaveTimer) return;
  sessionSaveTimer = window.setTimeout(() => {
    sessionSaveTimer = 0;
    flushPlaybackSession();
  }, SESSION_SAVE_DEBOUNCE_MS);
}

export function hydratePlaybackSessionFromStorage(): boolean {
  const restored = loadPlaybackSession();
  if (!restored.nowPlaying || restored.index < 0 || !restored.queue.length) {
    return false;
  }
  restoredPositionSec = restored.positionSec;
  usePlayer.setState({
    queue: restored.queue,
    index: restored.index,
    nowPlaying: restored.nowPlaying,
    status: 'paused',
    error: null,
    nativeActive: false,
    nativePlayhead: null,
  });
  updateMediaSession(restored.nowPlaying);
  return true;
}

export const usePlayer = create<PlayerState>()((set, get) => ({
  ...loadSettings(),
  queue: initialSession.queue,
  index: initialSession.index,
  nowPlaying: initialSession.nowPlaying,
  status: initialSession.nowPlaying ? 'paused' : 'idle',
  error: null,
  deck: 0,
  automixState: null,
  mixing: false,
  sleepTimerEndMs: null,
  sleepAfterTrack: false,
  desktopOutputMode: 'shared',
  bitPerfectStatus: null,
  nativeActive: false,
  nativePlayhead: null,

  registerLocalTracks(tracks) {
    for (const t of tracks) {
      localTrackMeta.set(t.id, { filePath: t.filePath, codec: t.codec });
    }
  },

  registerRemoteTracks(tracks) {
    for (const t of tracks) {
      remoteTrackMeta.set(t.id, {
        proxyUrl: t.streamProxyUrl,
        proxyKey: t.proxyKey,
        codec: t.codec,
        fileName: t.fileName,
        sourceKind: t.sourceKind,
      });
    }
  },

  playTracks(tracks, startIndex, source) {
    if (!tracks.length) return;
    const { queue, index, shuffle } = get();
    lastCompletedTrack = null;
    consecutiveAutoplaySkips = 0;
    sessionSkippedArtists.clear();
    pivotAnchorTrack = null;
    const picked = tracks[Math.min(Math.max(startIndex, 0), tracks.length - 1)];
    if (picked) tasteStore.recordManualIntent(picked);
    const built = buildContextQueue(queue, index, tracks, startIndex, source);
    if (shuffle) {
      canonical = positions(built.timeline);
      set({ queue: shuffledStartingOrder(built.timeline, built.startIndex) });
      void startAt(0);
    } else {
      canonical = null;
      set({ queue: built.timeline });
      void startAt(built.startIndex);
    }
    intent();
  },

  playTrack(track, source) {
    const { queue, index } = get();
    lastCompletedTrack = null;
    consecutiveAutoplaySkips = 0;
    sessionSkippedArtists.clear();
    pivotAnchorTrack = null;
    tasteStore.recordManualIntent(track);
    canonical = null;
    set({ queue: buildOneOffQueue(queue, index, track, source) });
    void startAt(0);
    intent();
  },

  async playVideo(videoId, hint = {}) {
    get().playTrack(
      {
        videoId,
        title: hint.title ?? '',
        artists: hint.artist ? [{ name: hint.artist, id: null }] : [],
        album: null,
        durationSec: hint.durationSec ?? null,
        explicit: false,
        thumbnail: hint.artworkUrl ?? null,
        index: null,
        plays: null,
      },
      { title: 'Debug', type: 'other' },
    );
  },

  playNext(tracks, source = null) {
    insertUser(tracks, source, true);
    intent();
  },

  addToQueue(tracks, source = null) {
    insertUser(tracks, source, false);
    intent();
  },

  jumpTo(target) {
    const { queue, index, status } = get();
    if (target === index) return;
    const currentEntry = queue[index];
    const targetEntry = queue[target];
    if (target > index && currentEntry) {
      recordManualAdvanceOutcome(currentEntry, status, { allowPivot: false });
    }
    if (targetEntry) {
      tasteStore.recordManualIntent(targetEntry.track, 1.4);
      consecutiveAutoplaySkips = 0;
    }
    const jumped = applyJump(queue, index, target);
    if (!jumped) return;
    set({ queue: jumped.timeline });
    void startAt(jumped.index);
    intent();
  },

  removeAt(at) {
    const { queue, index } = get();
    if (at === index || at < 0 || at >= queue.length) return;
    const removed = queue[at];
    if (removed?.tier === 'autoplay') {
      tasteStore.recordRemovedFromQueue(removed.track);
    }
    set({ queue: queue.filter((_, i) => i !== at), index: at < index ? index - 1 : index });
    void refillAutoplay();
    intent();
  },

  move(from, to, targetSection) {
    const { queue, index } = get();
    const next = moveUpcomingEntry(queue, index, from, to, targetSection);
    if (!next) return;
    set({ queue: next });
    intent();
  },

  clearUpNext() {
    const { queue, index } = get();
    const drop = new Set(upcomingUserQueueIndices(queue.map((e) => e.tier), index));
    set({ queue: queue.filter((_, i) => !drop.has(i)) });
    intent();
  },

  next() {
    void advance(false).then(intent);
  },

  previous() {
    const { index, queue, repeat } = get();
    const head = getPlayhead();
    if (head && head.sec > BACK_RESTARTS_AFTER_SEC) return get().seek(0);
    if (index > 0) void startAt(index - 1);
    else if (repeat === 'all' && queue.length > 1) void startAt(queue.length - 1);
    else return get().seek(0);
    intent();
  },

  togglePlay() {
    const { nowPlaying, status, index, nativeActive, nativePlayhead } = get();
    if (!nowPlaying) return;

    if (castHooks?.isConnected()) {
      const pausing = status === 'playing' || status === 'buffering';
      if (pausing) {
        castHooks.pause();
        set({ status: 'paused' });
      } else {
        castHooks.play();
        set({ status: 'playing' });
      }
      intent();
      return;
    }

    if (nativeActive) {
      const head = getPlayhead();
      const currentSec = head?.sec ?? nativePlayhead?.positionSec ?? 0;
      const durSec = nativePlayhead?.durationSec ?? nowPlaying.durationSec;
      const activeRate = bitPerfectBypassActive() ? 1 : get().playbackRate;
      const resuming = status !== 'playing' && status !== 'buffering';
      if (partyHooks?.onLockedTransport(resuming)) return;
      if (!resuming) {
        cancelQualityUpgrade();
        void desktopApi.audioPause().catch(() => {});
        set({
          status: 'paused',
          nativePlayhead: {
            trackId: nowPlaying.videoId,
            positionSec: currentSec,
            durationSec: durSec,
            playbackRate: activeRate,
            updatedAtMs: performance.now(),
            paused: true,
          },
        });
      } else {
        if (!partyHooks?.shouldDeferPlay()) {
          void desktopApi.audioResume().catch(() => {});
          set({
            status: 'playing',
            nativePlayhead: {
              trackId: nowPlaying.videoId,
              positionSec: currentSec,
              durationSec: durSec,
              playbackRate: activeRate,
              updatedAtMs: performance.now(),
              paused: false,
            },
          });
        }
      }
      intent();
      return;
    }

    // A loop mix holds both elements paused while the stretch deck carries playback.
    const wasLoopMixing = Boolean(graph?.dj.loopMixing);
    const currentDeck = decks?.[active];
    const audio = getAudio();
    const hasLoadedAudio = Boolean(audio && currentDeck?.loadedTrackId === nowPlaying.videoId);
    const audioHasError = Boolean(audio?.error);
    const missingDirectSrc = Boolean(
      currentDeck?.directUrlActive &&
        audio &&
        !audio.currentSrc &&
        !audio.src &&
        !currentDeck.hls &&
        !currentDeck.shaka,
    );
    const needsFreshLoad = !hasLoadedAudio || !audio || audioHasError || missingDirectSrc || status === 'error';
    const resuming = !wasLoopMixing && (needsFreshLoad || audio.paused);
    // A routed graph left suspended (no gesture when it was built) would play silence.
    if (resuming) void graph?.ctx.resume();
    // A listener in a party the host has locked: the press moves this device alone.
    if (partyHooks?.onLockedTransport(resuming)) return;
    if (wasLoopMixing) {
      cancelQualityUpgrade();
      cancelCrossfade(false);
      if (audio && !audio.paused) audio.pause();
      graph?.tap?.flush();
      set({ status: 'paused' });
      if (!isTauriDesktop() && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    } else if (needsFreshLoad) {
      // A stopped, errored, or restored session track starts again from its saved timestamp.
      const startSec = restoredPositionSec ?? (hasLoadedAudio && audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
      restoredPositionSec = null;
      void startAt(index, { startSec });
    } else if (audio.paused) {
      // In a party, a resume waits for the instant the server schedules for everyone.
      if (!partyHooks?.shouldDeferPlay()) {
        void audio.play().catch((e: unknown) => {
          if (e instanceof DOMException && e.name === 'NotAllowedError') {
            trackLog.w(`play() refused: ${String(e)}`);
            return;
          }
          trackLog.w(`play() failed (${String(e)}); reloading stream`, nowPlaying.videoId);
          void startAt(index, { startSec: Number.isFinite(audio.currentTime) ? audio.currentTime : 0 });
        });
      }
    } else {
      cancelQualityUpgrade();
      cancelCrossfade();
      audio.pause();
      graph?.tap?.flush();
    }
    intent();
  },

  seek(seconds) {
    const { nativeActive, nativePlayhead, nowPlaying, status } = get();
    if (nowPlaying?.isLive) return;
    if (castHooks?.isConnected()) {
      const dur = nowPlaying?.durationSec ?? seconds;
      const clamped = Math.max(0, Math.min(seconds, dur || seconds));
      castHooks.seek(clamped);
      flushPlaybackSession();
      intent();
      return;
    }
    if (nativeActive) {
      cancelQualityUpgrade();
      const dur = nativePlayhead?.durationSec ?? nowPlaying?.durationSec ?? seconds;
      const clamped = Math.max(0, Math.min(seconds, dur || seconds));
      void desktopApi.audioSeek(clamped).catch(() => {});
      set({
        nativePlayhead: {
          trackId: nowPlaying?.videoId ?? nativePlayhead?.trackId ?? null,
          positionSec: clamped,
          durationSec: dur,
          playbackRate: bitPerfectBypassActive() ? 1 : get().playbackRate,
          updatedAtMs: performance.now(),
          paused: status !== 'playing',
        },
      });
      flushPlaybackSession();
      intent();
      return;
    }
    const audio = getAudio();
    if (!audio || (nowPlaying && decks?.[active]?.loadedTrackId !== nowPlaying.videoId)) {
      if (restoredPositionSec !== null && nowPlaying) {
        const dur = nowPlaying.durationSec || seconds;
        restoredPositionSec = Math.max(0, Math.min(seconds, dur > 0 ? dur : seconds));
        flushPlaybackSession();
        intent();
      }
      return;
    }
    cancelQualityUpgrade();
    cancelCrossfade();
    audio.currentTime = Math.max(0, Math.min(seconds, audio.duration || seconds));
    graph?.tap?.flush();
    updatePositionState();
    flushPlaybackSession();
    intent();
  },

  toggleShuffle() {
    const { queue, index, shuffle } = get();
    const head = queue.slice(0, index + 1);
    const upcoming = queue.slice(index + 1);
    if (!shuffle) {
      canonical = positions(queue);
      const order = shuffledUpcomingOrder(upcoming.map((e) => e.tier));
      set({ shuffle: true, queue: [...head, ...order.map((i) => upcoming[i]!)] });
    } else {
      // Back to the order the queue had, by section; tracks added since keep their place at the end.
      const known = canonical ?? new Map<string, number>();
      const restored = upcoming
        .map((entry, i) => ({ i, at: known.get(entry.entryId) ?? Number.MAX_SAFE_INTEGER - upcoming.length + i }))
        .sort((a, b) => a.at - b.at)
        .map((x) => x.i);
      const order = sectionedOrder(restored, upcoming.map((e) => e.tier));
      canonical = null;
      set({ shuffle: false, queue: [...head, ...order.map((i) => upcoming[i]!)] });
    }
    saveSettings(get());
  },

  cycleRepeat() {
    const repeat: RepeatMode = { off: 'all', all: 'one', one: 'off' }[get().repeat] as RepeatMode;
    set({ repeat });
    saveSettings(get());
    if (repeat === 'off') void refillAutoplay(true);
  },

  setAutoplay(autoplay) {
    set({ autoplay });
    saveSettings(get());
    if (autoplay) void refillAutoplay(true);
    else {
      // Turning it off takes the radio out of what's to come.
      const { queue, index } = get();
      set({ queue: queue.filter((e, i) => i <= index || e.tier !== 'autoplay') });
    }
  },

  setAutoplayMode(mode) {
    const autoplayMode = normalizeAutoplayMode(mode);
    set({ autoplayMode });
    saveSettings(get());
    const { autoplay, repeat, queue, index } = get();
    if (partyHooks?.inParty()) return;
    if (index >= 0) {
      const pruned = queue.filter((entry, i) => i <= index || entry.tier !== 'autoplay');
      if (pruned.length !== queue.length) set({ queue: pruned });
    }
    exhaustedSeeds.clear();
    autoplaySeed = null;
    if (autoplay && repeat === 'off' && index >= 0) {
      void (refilling ? refilling.then(() => refillAutoplay(true)) : refillAutoplay(true));
    }
  },

  setAutoplayQueueSize(size) {
    const autoplayQueueSize = normalizeAutoplayQueueSize(size);
    set({ autoplayQueueSize });
    saveSettings(get());
    const { queue, index, autoplay, repeat } = get();
    if (index >= 0) {
      let seenAutoplay = 0;
      const trimmed = queue.filter((entry, i) => {
        if (i <= index || entry.tier !== 'autoplay') return true;
        seenAutoplay++;
        return seenAutoplay <= autoplayQueueSize;
      });
      if (trimmed.length !== queue.length) {
        set({ queue: trimmed });
      }
    }
    if (autoplay && repeat === 'off' && index >= 0) {
      void (refilling ? refilling.then(() => refillAutoplay(true)) : refillAutoplay(true));
    }
  },

  refreshAutoplay() {
    const { autoplay, repeat, queue, index } = get();
    if (!autoplay || repeat !== 'off' || index < 0 || partyHooks?.inParty()) return;
    const pruned = queue.filter((entry, i) => i <= index || entry.tier !== 'autoplay');
    if (pruned.length !== queue.length) set({ queue: pruned });
    consecutiveAutoplaySkips = 0;
    exhaustedSeeds.clear();
    autoplaySeed = null;
    void (refilling ? refilling.then(() => refillAutoplay(true)) : refillAutoplay(true));
    intent();
  },

  dislikeAutoplayTrack(at) {
    if (partyHooks?.inParty()) return;
    const { queue, index, autoplay, repeat } = get();
    if (at === index || at < 0 || at >= queue.length) return;
    const entry = queue[at];
    if (!entry) return;
    tasteStore.recordDislike(entry.track);
    for (const key of extractArtistKeys(artistLine(entry.track))) {
      sessionSkippedArtists.add(key);
    }
    set({ queue: queue.filter((_, i) => i !== at), index: at < index ? index - 1 : index });
    autoplaySeed = null;
    if (autoplay && repeat === 'off' && index >= 0) {
      void (refilling ? refilling.then(() => refillAutoplay(true)) : refillAutoplay(true));
    }
    intent();
  },

  resetRecommendationMemory() {
    tasteStore.resetFeedback();
    lastCompletedTrack = null;
    lastRecordedEntryId = null;
    consecutiveAutoplaySkips = 0;
    sessionSkippedArtists.clear();
    pivotAnchorTrack = null;
    exhaustedSeeds.clear();
    autoplaySeed = null;
    const { autoplay, repeat, queue, index } = get();
    if (autoplay && repeat === 'off' && index >= 0 && !partyHooks?.inParty()) {
      const pruned = queue.filter((entry, i) => i <= index || entry.tier !== 'autoplay');
      if (pruned.length !== queue.length) set({ queue: pruned });
      void (refilling ? refilling.then(() => refillAutoplay(true)) : refillAutoplay(true));
    }
  },

  setVolume(volume) {
    const casting = castHooks?.isConnected() ?? false;
    if (!casting && get().bitPerfectStatus?.active) return;
    const nextVol = Math.min(1, Math.max(0, volume));
    set({ volume: nextVol, muted: false });
    applyVolumes();
    saveSettings(get());
    if (casting) {
      castHooks?.setVolume(nextVol);
      return;
    }
    if (isTauriDesktop()) {
      void desktopApi.audioSetVolume(nextVol, false).catch(() => {});
    }
  },

  toggleMute() {
    const casting = castHooks?.isConnected() ?? false;
    if (!casting && get().bitPerfectStatus?.active) return;
    const nextMuted = !get().muted;
    set({ muted: nextMuted });
    applyVolumes();
    saveSettings(get());
    if (casting) {
      castHooks?.setVolume(nextMuted ? 0 : get().volume);
      return;
    }
    if (isTauriDesktop()) {
      void desktopApi.audioSetVolume(get().volume, nextMuted).catch(() => {});
    }
  },

  setCrossfade(crossfadeSec) {
    set({ crossfadeSec, automix: false });
    saveSettings(get());
    syncAutomix();
  },

  setAutomix(automix) {
    set({ automix, automixState: automix ? get().automixState : null });
    saveSettings(get());
    syncAutomix();
  },

  setAutomixBars(automixBars) {
    set({ automixBars });
    saveSettings(get());
    if (graph) graph.dj.transitionBars = automixBars;
  },

  setAutomixPerformance(automixPerformance) {
    set({ automixPerformance });
    saveSettings(get());
  },

  setShowNerdStats(showNerdStats) {
    set({ showNerdStats });
    saveSettings(get());
  },

  setPlaybackRate(rate) {
    if (bitPerfectBypassActive()) return;
    const clamped = Math.min(2, Math.max(0.5, Number(rate.toFixed(2))));
    set({ playbackRate: clamped });
    applyEffectivePlaybackRate();
    saveSettings(get());
    if (isTauriDesktop()) {
      void desktopApi
        .audioSnapshot()
        .then((snap) => desktopApi.audioUpdateSettings({ ...snap.settings, playbackRate: clamped }))
        .then((updated) => {
          queryClient.setQueryData(['desktop', 'audio', 'snapshot'], updated);
          syncNativePlayheadFromSnapshot(updated);
        })
        .catch(() => {});
    }
  },

  setSleepTimer(option) {
    if (option === null) {
      set({ sleepTimerEndMs: null, sleepAfterTrack: false });
    } else if (option === 'track') {
      set({ sleepTimerEndMs: null, sleepAfterTrack: true });
    } else {
      set({ sleepTimerEndMs: Date.now() + option * 60_000, sleepAfterTrack: false });
    }
  },

  setEq(patch) {
    const nextEq: EqConfig = { ...get().eq, ...patch };
    set({ eq: nextEq });
    saveSettings(get());
    if (graph) {
      applyCurrentDsp(graph);
    } else if (needsWebAudioGraph()) {
      syncAutomix();
    }
    if (isTauriDesktop()) {
      void desktopApi
        .audioSnapshot()
        .then((snap) => desktopApi.audioUpdateSettings({ ...snap.settings, eq: nextEq }))
        .then((updated) => {
          queryClient.setQueryData(['desktop', 'audio', 'snapshot'], updated);
          set({
            bitPerfectStatus: updated.bitPerfect,
            desktopOutputMode: updated.settings.outputMode,
          });
        })
        .catch(() => {});
    }
  },

  setBalance(balance) {
    const clamped = Math.min(1, Math.max(-1, Number(balance.toFixed(2))));
    set({ balance: clamped });
    saveSettings(get());
    if (graph) applyCurrentDsp(graph);
    else if (needsWebAudioGraph()) syncAutomix();
  },

  setOutputPrecision(outputPrecision) {
    set({ outputPrecision });
    saveSettings(get());
  },

  setPreferUsbDac(preferUsbDac) {
    set({ preferUsbDac });
    saveSettings(get());
  },

  setLoudnessNormalization(loudnessNormalization) {
    set({ loudnessNormalization });
    saveSettings(get());
    if (graph) applyCurrentDsp(graph);
  },

  setSkipSilence(skipSilence) {
    set({ skipSilence });
    saveSettings(get());
  },

  setSpatialAudio(spatialAudio) {
    set({ spatialAudio });
    saveSettings(get());
    if (graph) applyCurrentDsp(graph);
    else if (needsWebAudioGraph()) syncAutomix();
  },

  setDirectSourceStream(directSourceStream) {
    set({ directSourceStream });
    saveSettings(get());
  },

  setStreamingQuality(streamingQuality) {
    clearPrefetchedSources();
    set({ streamingQuality });
    saveSettings(get());
  },
}));

export interface PortablePlayerSettings {
  autoplay: boolean;
  autoplayMode: AutoplayMode;
  autoplayQueueSize: number;
  crossfadeSec: number;
  automix: boolean;
  automixBars: number;
  automixPerformance: AutomixPerformance;
  showNerdStats: boolean;
  playbackRate: number;
  eq: EqConfig;
  balance: number;
  loudnessNormalization: boolean;
  skipSilence: boolean;
  spatialAudio: boolean;
  streamingQuality: StreamingQuality;
  outputPrecision: OutputPrecision;
}

/** Exports playback preferences synced across devices, intentionally excluding PC-local DAC/device IDs. */
export function exportPortablePlayerSettings(
  state: Settings = usePlayer.getState(),
): PortablePlayerSettings {
  return {
    autoplay: state.autoplay,
    autoplayMode: state.autoplayMode,
    autoplayQueueSize: state.autoplayQueueSize,
    crossfadeSec: state.crossfadeSec,
    automix: state.automix,
    automixBars: state.automixBars,
    automixPerformance: state.automixPerformance,
    showNerdStats: state.showNerdStats,
    playbackRate: state.playbackRate,
    eq: state.eq,
    balance: state.balance,
    loudnessNormalization: state.loudnessNormalization,
    skipSilence: state.skipSilence,
    spatialAudio: state.spatialAudio,
    streamingQuality: state.streamingQuality,
    outputPrecision: state.outputPrecision,
  };
}

/** Applies portable playback preferences pulled from cloud sync without disturbing local hardware routing. */
export function applyPortablePlayerSettings(
  patch: Partial<PortablePlayerSettings> | null | undefined,
): void {
  if (!patch || typeof patch !== 'object') return;
  const store = usePlayer.getState();
  if (typeof patch.autoplay === 'boolean' && patch.autoplay !== store.autoplay) {
    store.setAutoplay(patch.autoplay);
  }
  if (
    patch.autoplayMode &&
    normalizeAutoplayMode(patch.autoplayMode) !== store.autoplayMode
  ) {
    store.setAutoplayMode(patch.autoplayMode);
  }
  if (typeof patch.autoplayQueueSize === 'number') {
    const normalizedSize = normalizeAutoplayQueueSize(patch.autoplayQueueSize);
    if (normalizedSize !== store.autoplayQueueSize) store.setAutoplayQueueSize(normalizedSize);
  }
  if (typeof patch.automix === 'boolean' && patch.automix !== store.automix) {
    store.setAutomix(patch.automix);
  } else if (
    typeof patch.crossfadeSec === 'number' &&
    !patch.automix &&
    patch.crossfadeSec !== store.crossfadeSec
  ) {
    store.setCrossfade(patch.crossfadeSec);
  }
  if (typeof patch.automixBars === 'number' && patch.automixBars !== store.automixBars) {
    store.setAutomixBars(patch.automixBars);
  }
  if (
    (patch.automixPerformance === 'low' ||
      patch.automixPerformance === 'balanced' ||
      patch.automixPerformance === 'high') &&
    patch.automixPerformance !== store.automixPerformance
  ) {
    store.setAutomixPerformance(patch.automixPerformance);
  }
  if (typeof patch.showNerdStats === 'boolean' && patch.showNerdStats !== store.showNerdStats) {
    store.setShowNerdStats(patch.showNerdStats);
  }
  if (typeof patch.playbackRate === 'number' && patch.playbackRate !== store.playbackRate) {
    store.setPlaybackRate(patch.playbackRate);
  }
  if (patch.eq && typeof patch.eq === 'object') {
    const eqChanged = JSON.stringify(patch.eq) !== JSON.stringify(store.eq);
    if (eqChanged) store.setEq(patch.eq);
  }
  if (typeof patch.balance === 'number' && patch.balance !== store.balance) {
    store.setBalance(patch.balance);
  }
  if (
    typeof patch.loudnessNormalization === 'boolean' &&
    patch.loudnessNormalization !== store.loudnessNormalization
  ) {
    store.setLoudnessNormalization(patch.loudnessNormalization);
  }
  if (typeof patch.skipSilence === 'boolean' && patch.skipSilence !== store.skipSilence) {
    store.setSkipSilence(patch.skipSilence);
  }
  if (typeof patch.spatialAudio === 'boolean' && patch.spatialAudio !== store.spatialAudio) {
    store.setSpatialAudio(patch.spatialAudio);
  }
  if (
    (patch.streamingQuality === 'lossless' ||
      patch.streamingQuality === 'high' ||
      patch.streamingQuality === 'normal') &&
    patch.streamingQuality !== store.streamingQuality
  ) {
    store.setStreamingQuality(patch.streamingQuality);
  }
  if (
    (patch.outputPrecision === 'pcm16' || patch.outputPrecision === 'float32') &&
    patch.outputPrecision !== store.outputPrecision
  ) {
    store.setOutputPrecision(patch.outputPrecision);
  }
}

// For browser-driven tests, next to __bcAudio.
if (import.meta.env.DEV) {
  Object.assign(window, {
    __bcPlayer: usePlayer,
    // AutoMix's analysis self-test: expect BPM ≈ 123.93 and Camelot 8A.
    __automixSelfTest: () => import('@/playback/automix/analysis/selftest').then((m) => m.analysisSelfTest()),
  });
}

function positions(queue: readonly QueueEntry[]): Map<string, number> {
  return new Map(queue.map((e, i) => [e.entryId, i]));
}

function insertUser(tracks: Track[], source: QueueSource | null, isNext: boolean) {
  if (!tracks.length) return;
  for (const track of tracks) tasteStore.recordManualIntent(track, 1.2);
  const { queue, index } = usePlayer.getState();
  const entries = tracks.map((t) => asEntry(t, 'user', source));
  if (index < 0) {
    usePlayer.setState({ queue: entries });
    void startAt(0);
    return;
  }
  const at = userQueueInsertionIndex(queue, index, isNext);
  usePlayer.setState({ queue: [...queue.slice(0, at), ...entries, ...queue.slice(at)] });
}

// ---- Loading and moving through the queue -------------------------------------------

/** Stops any local audio deck or WASAPI stream before transferring playback to a TV. */
export async function silenceLocalOutputForCast(): Promise<void> {
  cancelQualityUpgrade();
  cancelCrossfade();
  graph?.dj.stop();
  if (decks) {
    for (const d of decks) {
      silenceDeck(d);
    }
  }
  if (graph?.tap?.isEnabled) {
    await graph.tap.setRouting(false).catch(() => {});
  }
  if (usePlayer.getState().nativeActive) {
    await desktopApi.audioStop().catch(() => {});
    usePlayer.setState({
      nativeActive: false,
      nativePlayhead: null,
      bitPerfectStatus: null,
    });
  }
}

function silenceLocalAudioImmediate(): void {
  if (decks) {
    for (const d of decks) {
      silenceDeck(d);
    }
  }
  graph?.tap?.flush();
  if (isTauriDesktop() && usePlayer.getState().nativeActive) {
    void desktopApi.audioStop().catch(() => {});
    usePlayer.setState({
      nativeActive: false,
      nativePlayhead: null,
      bitPerfectStatus: null,
    });
  }
}

export async function resumeLocalAfterCast(startSec: number, autoplay: boolean): Promise<void> {
  const { index } = usePlayer.getState();
  if (index >= 0) {
    await startAt(index, { startSec, autoplay });
  }
}

export function handleCastTrackEnded(trackId: string): void {
  const state = usePlayer.getState();
  if (state.nowPlaying?.videoId !== trackId) return;
  endedListeners.forEach((listener) => listener());
  void advance(true).then(intent);
}

const FAST_SOURCE_RACE_MS = 2500;
const DIRECT_SOURCE_WAIT_MS = 12_000;
const BACKUP_SOURCE_WAIT_MS = 28_000;
const BACKGROUND_SOURCE_LOOKUP_MS = 25_000;
const MIN_REMAINING_FOR_UPGRADE_SEC = 20;
const UPGRADE_MICRO_FADE_MS = 80;
const UPGRADE_STEP_MS = 20;
const UPGRADE_PREBUFFER_TIMEOUT_MS = 12_000;

function formatReplacementMeta(replacement: ResolvedPlaybackSource) {
  const { payload } = replacement;
  const streamMeta = payload.stream;
  const codecLabel =
    streamMeta.codec?.toUpperCase() ??
    (streamMeta.format && streamMeta.format.toLowerCase() !== 'dash' && streamMeta.format.toLowerCase() !== 'hls'
      ? streamMeta.format.toUpperCase()
      : null) ??
    (streamMeta.lossless ? 'FLAC' : 'Audio');
  const detailParts = [codecLabel];
  if (streamMeta.bitDepth && streamMeta.sampleRateHz) {
    detailParts.push(`${streamMeta.bitDepth}-bit / ${+(streamMeta.sampleRateHz / 1000).toFixed(1)} kHz`);
  } else if (streamMeta.sampleRateHz && streamMeta.lossless) {
    detailParts.push(`${+(streamMeta.sampleRateHz / 1000).toFixed(1)} kHz`);
  } else if (streamMeta.bitrateKbps) {
    detailParts.push(`${streamMeta.bitrateKbps} kbps`);
  }
  detailParts.push(`via ${streamMeta.sourceName}`);
  const streamStats: StreamStats & { client: string } = {
    codec: codecLabel,
    itag: null,
    bitrateKbps: streamMeta.bitrateKbps,
    sampleRateHz: streamMeta.sampleRateHz,
    channels: 2,
    mode: 'direct',
    client: streamMeta.sourceName,
  };
  return {
    payload,
    streamMeta,
    codecLabel,
    streamInfo: detailParts.join(' · '),
    streamStats,
  };
}

function waitForAudioReady(
  audio: HTMLAudioElement,
  eventName: 'loadedmetadata' | 'canplay',
  isAlreadyReady: () => boolean,
  timeoutMs: number,
  onRegisterAbort: (abort: () => void) => void,
): Promise<void> {
  if (isAlreadyReady()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      audio.removeEventListener(eventName, onReady);
      audio.removeEventListener('error', onError);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onReady = () => finish();
    const onError = () => finish(new Error('Replacement stream failed to load'));
    const timer = window.setTimeout(() => finish(new Error('Replacement stream prebuffer timed out')), timeoutMs);
    audio.addEventListener(eventName, onReady, { once: true });
    audio.addEventListener('error', onError, { once: true });
    onRegisterAbort(() => finish(new Error('SupersededError')));
  });
}

async function beginNativeTrackPlayback(params: {
  entry: QueueEntry;
  token: number;
  startSec: number;
  autoplay: boolean;
  playNative: () => Promise<NativePlaybackSnapshot>;
  codecHint?: string | null;
  bitrateKbps?: number | null;
  sourceLabel?: string | null;
}): Promise<void> {
  const { entry, token, startSec, autoplay, playNative, codecHint, bitrateKbps, sourceLabel } = params;
  if (decks) {
    for (const d of decks) {
      silenceDeck(d);
    }
  }
  if (graph?.tap?.isEnabled) {
    await graph.tap.setRouting(false);
  }
  if (token !== loadToken) return;
  const curState = usePlayer.getState();
  await desktopApi.audioSetVolume(curState.volume, curState.muted).catch(() => {});
  const played = await playNative();
  if (token !== loadToken) {
    void desktopApi.audioStop().catch(() => {});
    return;
  }
  if (!autoplay) await desktopApi.audioPause().catch(() => {});
  queryClient.setQueryData(['desktop', 'audio', 'snapshot'], played);
  const dur = played.durationSec || entry.track.durationSec || 0;
  const effectiveRate = isBitPerfectBypassActive(played.settings, played.bitPerfect) ? 1 : played.playbackRate;
  const driverLabel = played.bitPerfect.exact
    ? 'WASAPI Bit-Exact'
    : (played.bitPerfect.driver ?? 'WASAPI Exclusive');
  const resolvedCodec = codecHint ?? played.codec ?? 'PCM';
  usePlayer.setState({
    nativeActive: true,
    nativePlayhead: {
      trackId: entry.track.videoId,
      positionSec: startSec,
      durationSec: dur,
      playbackRate: effectiveRate,
      updatedAtMs: performance.now(),
      paused: !autoplay,
    },
    desktopOutputMode: played.settings.outputMode,
    bitPerfectStatus: played.bitPerfect,
    nowPlaying: {
      ...hintOf(entry.track),
      durationSec: dur,
      streamInfo: sourceLabel
        ? `${resolvedCodec} · ${driverLabel} via ${sourceLabel}`
        : `${resolvedCodec} · ${driverLabel}`,
      stream: {
        codec: resolvedCodec,
        itag: null,
        bitrateKbps: bitrateKbps ?? null,
        sampleRateHz: played.sampleRateHz,
        channels: played.channels,
        mode: 'direct',
        client: sourceLabel ? `${sourceLabel} (${driverLabel})` : driverLabel,
      },
    },
    status: autoplay ? 'playing' : 'paused',
    error: null,
  });
  applyVolumes();
  updateMediaSession(usePlayer.getState().nowPlaying);
  afterTrackStarted();
}

async function beginAudioElementPlayback(params: {
  deck: Deck;
  entry: QueueEntry;
  url: string;
  token: number;
  startSec: number;
  autoplay: boolean;
  settings: AudioSettings | null;
  streamInfo: string;
  streamStats: (StreamStats & { client: string }) | null;
  mimeType?: string | null;
  format?: string | null;
  transport?: string | null;
  originalUrl?: string | null;
}): Promise<void> {
  const {
    deck,
    entry,
    url,
    token,
    startSec,
    autoplay,
    settings,
    streamInfo,
    streamStats,
    mimeType,
    format,
    transport,
    originalUrl,
  } = params;
  if (token !== loadToken) return;
  deck.loadedTrackId = null;
  await deck.engine.stop().catch(() => {});
  if (token !== loadToken) return;
  deck.directUrlActive = true;
  await attachAudioSource(deck, url, { mimeType, format, transport, originalUrl });
  if (token !== loadToken) {
    silenceDeck(deck);
    return;
  }
  applyEffectivePlaybackRate(settings);
  if (startSec > 0) deck.audio.currentTime = startSec;
  if (autoplay) {
    try {
      await deck.audio.play();
    } catch (err) {
      if (token !== loadToken) {
        silenceDeck(deck);
      }
      throw err;
    }
  }
  if (token !== loadToken) {
    silenceDeck(deck);
    return;
  }
  deck.loadedTrackId = entry.track.videoId;
  const dur = Number.isFinite(deck.audio.duration) ? deck.audio.duration : (entry.track.durationSec ?? 0);
  const actuallyPlaying = autoplay && !deck.audio.paused && !deck.audio.ended;
  usePlayer.setState({
    nowPlaying: {
      ...hintOf(entry.track),
      durationSec: dur,
      streamInfo,
      stream: streamStats,
    },
    status: actuallyPlaying ? 'playing' : 'paused',
  });
  updateMediaSession(usePlayer.getState().nowPlaying);
  afterTrackStarted();
  syncAutomix(settings);
}

async function tryPlayResolvedReplacement(params: {
  deck: Deck;
  entry: QueueEntry;
  replacement: ResolvedPlaybackSource;
  token: number;
  startSec: number;
  autoplay: boolean;
  exclusive: boolean;
  settings: AudioSettings | null;
}): Promise<boolean> {
  const { deck, entry, replacement, token, startSec, autoplay, exclusive, settings } = params;
  const trackId = entry.track.videoId;
  const { payload, streamMeta, codecLabel, streamInfo, streamStats } = formatReplacementMeta(replacement);
  const hlsStream = isHlsStream(
    payload.stream.url,
    payload.stream.mimeType,
    payload.stream.format,
    payload.stream.transport,
  );
  const dashStream = isDashStream(
    payload.stream.url,
    payload.stream.mimeType,
    payload.stream.format,
    payload.stream.transport,
  );
  const adaptiveManifest = hlsStream || dashStream;

  if (exclusive && !adaptiveManifest) {
    try {
      await beginNativeTrackPlayback({
        entry,
        token,
        startSec,
        autoplay,
        codecHint: codecLabel,
        bitrateKbps: streamMeta.bitrateKbps,
        sourceLabel: streamMeta.sourceName,
        playNative: () =>
          desktopApi.audioPlayRemoteSource(
            trackId,
            payload.proxyKey,
            extensionForResolvedStream(payload),
            startSec,
          ),
      });
      return true;
    } catch (err) {
      if (token !== loadToken) return true;
      trackLog.w(
        `Native decode failed for ${streamMeta.sourceName}, falling back: ${err instanceof Error ? err.message : String(err)}`,
        trackId,
      );
    }
  }

  try {
    await beginAudioElementPlayback({
      deck,
      entry,
      url: payload.proxyUrl,
      token,
      startSec,
      autoplay,
      settings,
      streamInfo,
      streamStats,
      mimeType: payload.stream.mimeType,
      format: payload.stream.format,
      transport: payload.stream.transport,
      originalUrl: payload.stream.url,
    });
    return true;
  } catch (err) {
    if (token !== loadToken) return true;
    silenceDeck(deck);
    trackLog.w(
      `Source playback failed for ${streamMeta.sourceName}, falling back: ${err instanceof Error ? err.message : String(err)}`,
      trackId,
    );
    return false;
  }
}

async function upgradeActiveTrackToSource(params: {
  entry: QueueEntry;
  token: number;
  replacement: ResolvedPlaybackSource;
  settings: AudioSettings | null;
}): Promise<void> {
  const { entry, token, replacement, settings } = params;
  const trackId = entry.track.videoId;
  if (token !== loadToken) return;

  const canStillUpgrade = () => {
    if (token !== loadToken) return false;
    const s = usePlayer.getState();
    if (s.nowPlaying?.videoId !== trackId) return false;
    if (s.status !== 'playing' && s.status !== 'buffering') return false;
    if (s.mixing || holding || fade || castHooks?.isConnected()) return false;
    const head = getPlayhead();
    const curSec = head?.sec ?? 0;
    const durSec = s.nowPlaying.durationSec || decks?.[active]?.audio.duration || 0;
    if (durSec > 0 && durSec - curSec < MIN_REMAINING_FOR_UPGRADE_SEC) return false;
    return true;
  };

  if (!canStillUpgrade()) return;

  const { payload, streamMeta, codecLabel, streamInfo, streamStats } = formatReplacementMeta(replacement);
  const hlsStream = isHlsStream(
    payload.stream.url,
    payload.stream.mimeType,
    payload.stream.format,
    payload.stream.transport,
  );
  const dashStream = isDashStream(
    payload.stream.url,
    payload.stream.mimeType,
    payload.stream.format,
    payload.stream.transport,
  );
  const adaptiveManifest = hlsStream || dashStream;
  const exclusive = isExclusiveOutputMode(settings?.outputMode);
  if (exclusive && adaptiveManifest) return;

  if (exclusive) {
    try {
      const initialSec = getPlayhead()?.sec ?? 0;
      const played = await desktopApi.audioPlayRemoteSource(
        trackId,
        payload.proxyKey,
        extensionForResolvedStream(payload),
        initialSec,
      );
      if (!canStillUpgrade()) {
        void desktopApi.audioStop().catch(() => {});
        return;
      }
      const syncedSec = decks?.[active]?.audio.currentTime ?? (getPlayhead()?.sec ?? initialSec);
      if (syncedSec > 0) {
        await desktopApi.audioSeek(syncedSec).catch(() => {});
      }
      if (decks) {
        for (const d of decks) silenceDeck(d);
      }
      if (graph?.tap?.isEnabled) {
        await graph.tap.setRouting(false).catch(() => {});
      }
      queryClient.setQueryData(['desktop', 'audio', 'snapshot'], played);
      const dur = played.durationSec || usePlayer.getState().nowPlaying?.durationSec || entry.track.durationSec || 0;
      const effectiveRate = isBitPerfectBypassActive(played.settings, played.bitPerfect) ? 1 : played.playbackRate;
      const driverLabel = played.bitPerfect.exact
        ? 'WASAPI Bit-Exact'
        : (played.bitPerfect.driver ?? 'WASAPI Exclusive');
      usePlayer.setState((s) => ({
        nativeActive: true,
        nativePlayhead: {
          trackId,
          positionSec: syncedSec,
          durationSec: dur,
          playbackRate: effectiveRate,
          updatedAtMs: performance.now(),
          paused: false,
        },
        desktopOutputMode: played.settings.outputMode,
        bitPerfectStatus: played.bitPerfect,
        nowPlaying: s.nowPlaying
          ? {
              ...s.nowPlaying,
              durationSec: dur,
              streamInfo: `${codecLabel} · ${driverLabel} via ${streamMeta.sourceName}`,
              stream: {
                codec: codecLabel,
                itag: null,
                bitrateKbps: streamMeta.bitrateKbps ?? null,
                sampleRateHz: played.sampleRateHz,
                channels: played.channels,
                mode: 'direct',
                client: `${streamMeta.sourceName} (${driverLabel})`,
              },
            }
          : s.nowPlaying,
        status: 'playing',
      }));
      applyVolumes();
    } catch (err) {
      if (token === loadToken) {
        trackLog.w(
          `Background native upgrade skipped for ${streamMeta.sourceName}: ${err instanceof Error ? err.message : String(err)}`,
          trackId,
        );
      }
    }
    return;
  }

  const all = await getDecks();
  if (!canStillUpgrade()) return;

  const frontIndex = active;
  const backIndex = 1 - frontIndex;
  const front = all[frontIndex]!;
  const back = all[backIndex]!;

  let rampTimer = 0;
  let eventAbort: (() => void) | null = null;
  let aborted = false;

  const abortUpgrade = () => {
    aborted = true;
    if (rampTimer) {
      window.clearTimeout(rampTimer);
      rampTimer = 0;
    }
    eventAbort?.();
    if (active === frontIndex) {
      silenceDeck(back);
      back.gain = 1;
      front.gain = 1;
      applyVolumes();
    } else if (active === backIndex) {
      silenceDeck(front);
      back.gain = 1;
      front.gain = 1;
      applyVolumes();
    }
  };
  activeUpgradeCancel = abortUpgrade;

  try {
    silenceDeck(back);
    back.gain = 0;
    if (graph) {
      graph.decks[backIndex]?.fader.gain.setValueAtTime(0, graph.ctx.currentTime);
    } else {
      back.audio.volume = 0;
    }
    back.directUrlActive = true;
    await attachAudioSource(back, payload.proxyUrl, {
      mimeType: payload.stream.mimeType,
      format: payload.stream.format,
      transport: payload.stream.transport,
      originalUrl: payload.stream.url,
    });
    if (aborted || !canStillUpgrade()) {
      abortUpgrade();
      return;
    }
    applyEffectivePlaybackRate(settings);

    await waitForAudioReady(
      back.audio,
      'loadedmetadata',
      () => back.audio.readyState >= 1,
      UPGRADE_PREBUFFER_TIMEOUT_MS,
      (fn) => {
        eventAbort = fn;
      },
    );
    if (aborted || !canStillUpgrade()) {
      abortUpgrade();
      return;
    }

    const expectedDur = usePlayer.getState().nowPlaying?.durationSec || front.audio.duration || 0;
    if (Number.isFinite(back.audio.duration) && back.audio.duration > 0 && expectedDur > 0) {
      const maxDrift = Math.max(useSources.getState().trackLengthToleranceSec, 5);
      if (Math.abs(back.audio.duration - expectedDur) > maxDrift) {
        trackLog.w(
          `Upgrade rejected: decoded duration ${Math.round(back.audio.duration)}s differs from ${Math.round(expectedDur)}s`,
          trackId,
        );
        abortUpgrade();
        return;
      }
    }

    back.audio.currentTime = front.audio.currentTime;
    await waitForAudioReady(
      back.audio,
      'canplay',
      () => back.audio.readyState >= 3,
      UPGRADE_PREBUFFER_TIMEOUT_MS,
      (fn) => {
        eventAbort = fn;
      },
    );
    if (aborted || !canStillUpgrade()) {
      abortUpgrade();
      return;
    }

    back.audio.currentTime = front.audio.currentTime;
    await back.audio.play();
    if (aborted || !canStillUpgrade() || back.audio.paused || back.audio.error) {
      abortUpgrade();
      return;
    }

    if (Math.abs(back.audio.currentTime - front.audio.currentTime) > 0.045) {
      back.audio.currentTime = front.audio.currentTime;
    }

    back.loadedTrackId = trackId;
    active = backIndex;
    const verifiedDur = Number.isFinite(back.audio.duration) && back.audio.duration > 0
      ? back.audio.duration
      : expectedDur;

    usePlayer.setState((s) => ({
      deck: s.deck + 1,
      status: 'playing',
      nowPlaying: s.nowPlaying
        ? {
            ...s.nowPlaying,
            durationSec: verifiedDur || s.nowPlaying.durationSec,
            streamInfo,
            stream: streamStats,
          }
        : s.nowPlaying,
    }));

    const fadeStarted = performance.now();
    await new Promise<void>((resolve) => {
      const step = () => {
        if (aborted || token !== loadToken) {
          resolve();
          return;
        }
        const t = Math.min(1, (performance.now() - fadeStarted) / UPGRADE_MICRO_FADE_MS);
        front.gain = Math.cos((t * Math.PI) / 2);
        back.gain = Math.sin((t * Math.PI) / 2);
        applyVolumes();
        if (t < 1) {
          rampTimer = window.setTimeout(step, UPGRADE_STEP_MS);
        } else {
          rampTimer = 0;
          back.gain = 1;
          front.gain = 1;
          silenceDeck(front);
          applyVolumes();
          resolve();
        }
      };
      step();
    });
    trackLog.i(`upgraded active stream to ${streamInfo}`, trackId);
  } catch (err) {
    if (!aborted && token === loadToken) {
      trackLog.w(
        `Background upgrade failed for ${streamMeta.sourceName}: ${err instanceof Error ? err.message : String(err)}`,
        trackId,
      );
    }
    abortUpgrade();
  } finally {
    if (activeUpgradeCancel === abortUpgrade) {
      activeUpgradeCancel = null;
    }
  }
}

/** Loads queue[at] into the deck in front and plays it. `auto` marks a move the player made on its own. */
async function startAt(
  at: number,
  {
    startSec = 0,
    auto = false,
    autoplay = true,
    backupOnly = false,
    fallbackReason,
    isRecovery = false,
    autoRetryAttempted = false,
  }: {
    startSec?: number;
    auto?: boolean;
    autoplay?: boolean;
    backupOnly?: boolean;
    fallbackReason?: string;
    isRecovery?: boolean;
    autoRetryAttempted?: boolean;
  } = {},
): Promise<void> {
  const state = usePlayer.getState();
  const entry = state.queue[at];
  if (!entry) return;
  restoredPositionSec = null;
  trackStartedAtMs = Date.now();
  lastRecordedEntryId = null;
  cancelQualityUpgrade();
  cancelCrossfade();
  const token = ++loadToken;
  pendingStartSec = startSec;
  const trackId = entry.track.videoId;
  if (!backupOnly && !isRecovery) {
    fatalBackupAttempted.delete(trackId);
    elementRecoveryAttempted.delete(trackId);
    prematureEndedRecoveryAttempted.delete(trackId);
    stallRecoveryAttempted.delete(trackId);
  }
  if (!auto && !isRecovery) {
    consecutiveAutoFailures = 0;
  }
  if (autoplay && graph?.ctx.state === 'suspended') {
    void graph.ctx.resume().catch(() => {});
  }
  const isRemoteFile = trackId.startsWith('webdav:') || trackId.startsWith('smb:');
  const isBackupTrack = trackId.startsWith('backup:');
  const isDirectLibrary = trackId.startsWith('local:') || isRemoteFile;

  silenceLocalAudioImmediate();

  if (castHooks?.isConnected()) {
    usePlayer.setState({ index: at, nowPlaying: hintOf(entry.track), status: 'loading', error: null });
    updateMediaSession(usePlayer.getState().nowPlaying);
    try {
      await silenceLocalOutputForCast();
      if (token !== loadToken) return;
      await castHooks.loadTrack({
        trackId,
        title: entry.track.title,
        artist: artistNames(entry.track),
        album: entry.track.album?.name ?? null,
        artworkUrl: entry.track.thumbnail,
        durationSec: entry.track.durationSec ?? 0,
        startSec,
        autoplay,
      });
      if (token !== loadToken) return;
      usePlayer.setState({
        status: autoplay ? 'playing' : 'paused',
        error: null,
      });
      afterTrackStarted();
    } catch (error) {
      if (token !== loadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      usePlayer.setState({ status: 'error', error: sanitizeUiErrorMessage(message) });
    }
    return;
  }

  usePlayer.setState({ index: at, nowPlaying: hintOf(entry.track), status: 'loading', error: null });
  updateMediaSession(usePlayer.getState().nowPlaying);
  try {
    const settings = await resolveDesktopAudioSettings();
    if (token !== loadToken) return;
    const exclusive = isExclusiveOutputMode(settings?.outputMode);

    if (isTauriDesktop() && trackId.startsWith('local:') && exclusive) {
      let localMeta = localTrackMeta.get(trackId);
      if (!localMeta) {
        const scanned = await desktopApi.localListTracks().catch(() => []);
        if (token !== loadToken) return;
        usePlayer.getState().registerLocalTracks(scanned);
        localMeta = localTrackMeta.get(trackId);
      }
      if (localMeta) {
        const meta = localMeta;
        await beginNativeTrackPlayback({
          entry,
          token,
          startSec,
          autoplay,
          codecHint: meta.codec,
          playNative: () => desktopApi.audioPlayFile(trackId, meta.filePath, startSec),
        });
        return;
      }
    }

    if (isTauriDesktop() && isRemoteFile) {
      let rMeta = remoteTrackMeta.get(trackId);
      if (!rMeta) {
        const list = trackId.startsWith('webdav:')
          ? await desktopApi.webdavListTracks().catch(() => [])
          : await desktopApi.smbListTracks().catch(() => []);
        if (token !== loadToken) return;
        usePlayer.getState().registerRemoteTracks(list);
        rMeta = remoteTrackMeta.get(trackId);
      }
      if (!rMeta) {
        throw new Error(
          trackId.startsWith('webdav:')
            ? 'This WebDAV file is unavailable. Check WebDAV under Settings -> Sources.'
            : 'This SMB file is unavailable. Check SMB under Settings -> Sources.',
        );
      }
      const meta = rMeta;
      const sourceLabel = meta.sourceKind === 'webdav' ? 'WebDAV' : 'SMB';
      if (exclusive) {
        await beginNativeTrackPlayback({
          entry,
          token,
          startSec,
          autoplay,
          codecHint: meta.codec,
          sourceLabel,
          playNative: () =>
            desktopApi.audioPlayRemoteSource(trackId, meta.proxyKey, extensionFromName(meta.fileName), startSec),
        });
        return;
      }
      const all = await getDecks();
      if (token !== loadToken) return;
      const deck = all[active]!;
      silenceDeck(all[1 - active]!);
      deck.gain = 1;
      applyVolumes();
      applyEffectivePlaybackRate(settings);
      graph?.tap?.flush();
      if (desktopTapWanted(settings)) {
        await syncDesktopOutputRoute(settings ?? undefined);
        if (token !== loadToken) return;
      }
      await beginAudioElementPlayback({
        deck,
        entry,
        url: meta.proxyUrl,
        token,
        startSec,
        autoplay,
        settings,
        streamInfo: `${meta.codec} · ${sourceLabel}`,
        streamStats: {
          codec: meta.codec,
          itag: null,
          bitrateKbps: null,
          sampleRateHz: null,
          channels: 2,
          mode: 'direct',
          client: sourceLabel,
        },
      });
      return;
    }

    const all = await getDecks();
    if (token !== loadToken) return;
    const deck = all[active]!;
    silenceDeck(all[1 - active]!);
    deck.gain = 1;
    applyVolumes();
    applyEffectivePlaybackRate(settings);

    graph?.tap?.flush();
    if (desktopTapWanted(settings)) {
      await syncDesktopOutputRoute(settings ?? undefined);
      if (token !== loadToken) return;
    }

    let localMediaUrl: string | null = null;
    if (isTauriDesktop()) {
      if (trackId.startsWith('local:')) {
        localMediaUrl = await desktopApi.localMediaUrl(trackId).catch(() => null);
      } else {
        localMediaUrl = await desktopApi.downloadsMediaUrl(trackId).catch(() => null);
      }
      if (token !== loadToken) return;
    }

    if (localMediaUrl) {
      await beginAudioElementPlayback({
        deck,
        entry,
        url: localMediaUrl,
        token,
        startSec,
        autoplay,
        settings,
        streamInfo: trackId.startsWith('local:') ? 'Local file' : 'Offline download',
        streamStats: null,
      });
      return;
    }

    const { directSourceStream, streamingQuality } = usePlayer.getState();
    const baseResolveOpts: ReplacementResolveOptions = {
      streamingQuality,
      outputMode: settings?.outputMode ?? 'shared',
      activeDevice: getActiveOutputDevice(settings ?? null),
      shouldCancel: () => token !== loadToken,
    };

    if (isBackupTrack) {
      const cached = getBackupCandidateByVideoId(trackId);
      const resolvedBackup =
        (cached ? await resolveCandidatePlaybackSource(cached) : null) ??
        (await resolveBackupPlaybackSource(entry.track, {
          ...baseResolveOpts,
          maxQueriesPerSource: 2,
          timeoutMs: BACKUP_SOURCE_WAIT_MS,
        }));
      if (token !== loadToken) return;
      if (!resolvedBackup) {
        throw new Error('Backup music client could not load this track');
      }
      const started = await tryPlayResolvedReplacement({
        deck,
        entry,
        replacement: resolvedBackup,
        token,
        startSec,
        autoplay,
        exclusive,
        settings,
      });
      if (!started && token === loadToken) {
        throw new Error('Backup audio stream failed to start');
      }
      return;
    }

    let backgroundLookup: Promise<ResolvedPlaybackSource | null> | null = null;
    const attemptedSourceIds = new Set<string>();

    if (isTauriDesktop() && !isDirectLibrary && !backupOnly) {
      if (!useSources.getState().loaded) {
        await useSources.getState().loadFromBackend().catch(() => {});
        if (token !== loadToken) return;
      }
      const hasSources = listEligibleSourceIds(baseResolveOpts).length > 0;
      const prefetched = hasSources
        ? getPrefetchedSource(entry.track.videoId, baseResolveOpts.streamingQuality)
        : null;

      if (prefetched) {
        const started = await tryPlayResolvedReplacement({
          deck,
          entry,
          replacement: prefetched,
          token,
          startSec,
          autoplay,
          exclusive,
          settings,
        });
        if (started) return;
        attemptedSourceIds.add(prefetched.candidate.sourceId);
      }

      if (hasSources && directSourceStream) {
        const replacement = await resolveReplacementSource(entry.track, {
          ...baseResolveOpts,
          maxQueriesPerSource: 2,
          timeoutMs: DIRECT_SOURCE_WAIT_MS,
        });
        if (token !== loadToken) return;
        if (replacement) {
          const started = await tryPlayResolvedReplacement({
            deck,
            entry,
            replacement,
            token,
            startSec,
            autoplay,
            exclusive,
            settings,
          });
          if (started) return;
          attemptedSourceIds.add(replacement.candidate.sourceId);
        }
      } else if (hasSources) {
        const inFlight = resolveReplacementSource(entry.track, {
          ...baseResolveOpts,
          maxQueriesPerSource: 2,
          timeoutMs: BACKGROUND_SOURCE_LOOKUP_MS,
        });
        let raceTimer = 0;
        const raceOutcome = await Promise.race([
          inFlight.then((res) => ({ kind: 'resolved' as const, res })),
          new Promise<{ kind: 'timeout' }>((resolve) => {
            raceTimer = window.setTimeout(() => resolve({ kind: 'timeout' }), FAST_SOURCE_RACE_MS);
          }),
        ]);
        window.clearTimeout(raceTimer);
        if (token !== loadToken) return;

        if (raceOutcome.kind === 'resolved') {
          if (raceOutcome.res) {
            const started = await tryPlayResolvedReplacement({
              deck,
              entry,
              replacement: raceOutcome.res,
              token,
              startSec,
              autoplay,
              exclusive,
              settings,
            });
            if (started) return;
            attemptedSourceIds.add(raceOutcome.res.candidate.sourceId);
          }
        } else {
          backgroundLookup = inFlight;
        }
      }
    }

    const tryBackupFallback = async (): Promise<boolean> => {
      if (!isTauriDesktop() || isDirectLibrary || !useSources.getState().backupFallbackEnabled) return false;
      const backup = await resolveBackupPlaybackSource(entry.track, {
        ...baseResolveOpts,
        maxQueriesPerSource: 2,
        timeoutMs: BACKUP_SOURCE_WAIT_MS,
        excludeSourceIds: attemptedSourceIds,
      });
      if (token !== loadToken) return true;
      if (!backup) return false;
      const started = await tryPlayResolvedReplacement({
        deck,
        entry,
        replacement: backup,
        token,
        startSec,
        autoplay,
        exclusive,
        settings,
      });
      if (!started) attemptedSourceIds.add(backup.candidate.sourceId);
      return started;
    };

    if (backupOnly) {
      if (await tryBackupFallback()) return;
      throw new Error(fallbackReason || 'No YouTube client or backup music client would play this track');
    }

    if (!extensionReady()) {
      if (await tryBackupFallback()) return;
      usePlayer.setState({
        index: at,
        nowPlaying: { ...hintOf(entry.track), title: entry.track.title || 'Can’t play this here yet' },
        status: 'error',
        error: 'YouTube playback needs the BitChord extension.',
      });
      return;
    }

    deck.directUrlActive = false;
    deck.loadedTrackId = null;
    let track: LoadedTrack;
    try {
      track = await deck.engine.load(trackId, { startSec, autoplay });
    } catch (ytErr) {
      if (token !== loadToken || (ytErr instanceof Error && ytErr.name === 'SupersededError')) throw ytErr;
      trackLog.w(`YouTube failed (${ytErr instanceof Error ? ytErr.message : String(ytErr)}); trying backup sources`, trackId);
      if (await tryBackupFallback()) return;
      throw ytErr;
    }
    if (token !== loadToken) {
      silenceDeck(deck);
      return;
    }
    deck.loadedTrackId = trackId;
    applyEffectivePlaybackRate(settings);
    applyTrack(track, entry.track);
    const actuallyPlaying = autoplay && !deck.audio.paused && !deck.audio.ended;
    usePlayer.setState({ status: actuallyPlaying ? 'playing' : 'paused' });
    afterTrackStarted();
    syncAutomix(settings);

    if (backgroundLookup && autoplay && !track.isLive) {
      void backgroundLookup.then((replacement) => {
        if (replacement && token === loadToken) {
          void upgradeActiveTrackToSource({ entry, token, replacement, settings });
        }
      });
    }
  } catch (error) {
    if (token !== loadToken || (error instanceof Error && error.name === 'SupersededError')) return;
    const message = error instanceof Error ? error.message : String(error);
    const isPermanent = error instanceof Error && error.name === 'UnplayableError';
    usePlayer.setState({ status: 'error', error: sanitizeUiErrorMessage(message) });
    if (auto && !isPermanent && !autoRetryAttempted) {
      trackLog.w(`retrying transient failure before skipping: ${message}`, trackId);
      setTimeout(() => {
        if (token === loadToken) {
          void startAt(at, { startSec, auto: true, autoplay, autoRetryAttempted: true, isRecovery: true });
        }
      }, 1500);
      return;
    }
    // A track the player reached on its own that can't play is skipped, bounded to prevent queue cascades.
    if (auto && planNext(true)) {
      consecutiveAutoFailures += 1;
      if (consecutiveAutoFailures > MAX_CONSECUTIVE_AUTO_SKIPS) {
        trackLog.w(
          `stopping auto-skip after ${MAX_CONSECUTIVE_AUTO_SKIPS} consecutive failed tracks: ${message}`,
          trackId,
        );
        return;
      }
      trackLog.w(`skipping (${consecutiveAutoFailures}/${MAX_CONSECUTIVE_AUTO_SKIPS}): ${message}`, trackId);
      setTimeout(() => {
        if (token === loadToken) void advance(true);
      }, 1500);
    }
  }
}

type NextPlan = { kind: 'repeat-one' } | { kind: 'index'; queue: QueueEntry[]; index: number };

/**
 * What comes after the playing track, without doing it. `auto` is a track
 * ending (repeat-one replays it); a Next tap moves on regardless.
 */
function planNext(auto: boolean): NextPlan | null {
  const { queue, index, repeat } = usePlayer.getState();
  if (auto && repeat === 'one') return { kind: 'repeat-one' };
  if (index + 1 < queue.length) return { kind: 'index', queue, index: index + 1 };
  if (repeat !== 'off' && queue.length) {
    // Round again: the hand-queued tracks have had their turn; the context repeats.
    const tiers = queue.map((e) => e.tier);
    const played = new Set(playedUserQueueIndices(tiers, index));
    const kept = queue.filter((e, i) => !played.has(i) && (e.tier !== 'user' || i > index));
    return kept.length ? { kind: 'index', queue: kept, index: 0 } : null;
  }
  return null;
}

async function advance(auto: boolean): Promise<void> {
  const before = usePlayer.getState();
  const currentEntry = before.queue[before.index];
  if (auto) {
    if (currentEntry && before.status !== 'error') {
      recordNaturalCompletion(currentEntry);
    }
  } else if (currentEntry) {
    const pivoted = recordManualAdvanceOutcome(currentEntry, before.status, { allowPivot: true });
    if (pivoted) {
      if (refilling) await refilling.catch(() => {});
      const latest = usePlayer.getState();
      usePlayer.setState({
        queue: latest.queue.filter((e, i) => i <= latest.index || e.tier !== 'autoplay'),
      });
      exhaustedSeeds.clear();
      autoplaySeed = null;
    }
  }
  let plan = planNext(auto);
  if (!plan && usePlayer.getState().autoplay) {
    await refillAutoplay(true);
    plan = planNext(auto);
  }
  if (!plan) {
    // The end: leave the last track loaded and paused, as a music app does.
    if (auto) usePlayer.setState({ status: 'paused' });
    return;
  }
  if (plan.kind === 'repeat-one') {
    if (usePlayer.getState().nativeActive) {
      usePlayer.getState().seek(0);
      return;
    }
    const audio = getAudio();
    if (audio) {
      audio.currentTime = 0;
      graph?.tap?.flush();
      void audio.play();
    }
    return;
  }
  usePlayer.setState({ queue: plan.queue });
  await startAt(plan.index, { auto });
}

/** Once a track is under way: prune hand-queued tracks already played, and top up AutoPlay. */
function afterTrackStarted() {
  consecutiveAutoFailures = 0;
  trackStartedAtMs = Date.now();
  const { queue, index } = usePlayer.getState();
  const currentEntry = queue[index];
  if (currentEntry) {
    tasteStore.recordPlayed(currentEntry.track);
  }
  const played = new Set(playedUserQueueIndices(queue.map((e) => e.tier), index));
  if (played.size) {
    usePlayer.setState({
      queue: queue.filter((_, i) => !played.has(i)),
      index: index - [...played].filter((i) => i < index).length,
    });
  }
  void refillAutoplay();
  if (isTauriDesktop()) {
    const latest = usePlayer.getState();
    const upcomingTracks = latest.queue
      .slice(latest.index + 1, latest.index + 4)
      .map((item) => item.track);
    if (upcomingTracks.length > 0) {
      const devices = queryClient.getQueryData<AudioDeviceInfo[]>(DESKTOP_AUDIO_DEVICES_KEY) ?? [];
      const activeDevice = devices.find((d) => d.isDefault) ?? null;
      void prefetchUpcomingSources(upcomingTracks, {
        streamingQuality: latest.streamingQuality,
        outputMode: latest.desktopOutputMode,
        activeDevice,
      });
    }
  }
}

// ---- AutoPlay ---------------------------------------------------------------------

/**
 * How many AutoPlay tracks wait after the playing one by default (adjustable in Playback settings).
 * Topped back up on every track change, as on the phone: a suggestion that
 * starts playing is replaced by a new one at the end, rather than the whole
 * station arriving in one burst once the queue has run dry.
 */
let refilling: Promise<void> | null = null;
/** The track the last top-up was seeded from, so one track isn't asked about twice. */
let autoplaySeed: string | null = null;
/** Seeds that gave nothing new, so the same empty radio isn't asked for again. */
const exhaustedSeeds = new Set<string>();
let trackStartedAtMs = 0;
let lastCompletedTrack: Track | null = null;
let lastRecordedEntryId: string | null = null;
let consecutiveAutoplaySkips = 0;
const sessionSkippedArtists = new Set<string>();
let pivotAnchorTrack: Track | null = null;

function measuredPlayedSeconds(): { playedSec: number; durationSec: number | null } {
  const head = getPlayhead();
  const elapsedFallback = trackStartedAtMs > 0 ? Math.max(0, (Date.now() - trackStartedAtMs) / 1000) : 0;
  const playedSec = head && head.sec > 0 ? head.sec : elapsedFallback;
  const npDuration = usePlayer.getState().nowPlaying?.durationSec ?? 0;
  const durationSec = npDuration > 0 ? npDuration : null;
  return { playedSec, durationSec };
}

function recordNaturalCompletion(entry: QueueEntry): void {
  if (lastRecordedEntryId === entry.entryId) return;
  lastRecordedEntryId = entry.entryId;
  const { durationSec } = measuredPlayedSeconds();
  const resolvedDuration = entry.track.durationSec ?? durationSec ?? 180;
  tasteStore.recordCompletion(entry.track, 1.0, Math.max(resolvedDuration, 120), lastCompletedTrack);
  lastCompletedTrack = entry.track;
  consecutiveAutoplaySkips = 0;
}

function recordManualAdvanceOutcome(
  entry: QueueEntry,
  status: PlayerStatus,
  opts: { allowPivot: boolean },
): boolean {
  if (lastRecordedEntryId === entry.entryId || status === 'error') return false;
  const head = getPlayhead();
  const hasPlayed = status === 'playing' || (head !== null && head.sec > 0.5);
  if (!hasPlayed) return false;

  lastRecordedEntryId = entry.entryId;
  const { playedSec, durationSec: playheadDuration } = measuredPlayedSeconds();
  const durationSec = entry.track.durationSec ?? playheadDuration;

  const completed = tasteStore.recordCompletion(
    entry.track,
    durationSec && durationSec > 0 ? playedSec / durationSec : 0,
    playedSec,
    lastCompletedTrack,
  );
  if (completed) {
    lastCompletedTrack = entry.track;
    consecutiveAutoplaySkips = 0;
    return false;
  }

  const skippedEarly = tasteStore.recordEarlySkip(entry.track, playedSec, durationSec);
  if (!skippedEarly || entry.tier !== 'autoplay') return false;

  consecutiveAutoplaySkips += 1;
  for (const key of extractArtistKeys(artistLine(entry.track))) {
    sessionSkippedArtists.add(key);
  }
  if (opts.allowPivot && consecutiveAutoplaySkips >= 2) {
    consecutiveAutoplaySkips = 0;
    const { queue, index } = usePlayer.getState();
    const fallbackAnchor =
      lastCompletedTrack ??
      queue
        .slice(0, index)
        .reverse()
        .find((e) => e.tier !== 'autoplay')?.track ??
      null;
    pivotAnchorTrack = fallbackAnchor;
    return true;
  }
  return false;
}

async function readOptionalAutomixHints(ids: readonly string[]): Promise<Map<string, SonicHint> | undefined> {
  if (typeof indexedDB === 'undefined' || (!usePlayer.getState().automix && !graph)) return undefined;
  try {
    const { getAnalysis } = await import('@/playback/automix/db');
    const unique = [...new Set(ids)].slice(0, 36);
    const results = await Promise.race([
      Promise.all(unique.map((id) => getAnalysis(id).catch(() => undefined))),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 40)),
    ]);
    if (!results) return undefined;
    const map = new Map<string, SonicHint>();
    unique.forEach((id, i) => {
      const a = results[i];
      if (!a || a.bpm === null) return;
      map.set(id, { bpm: a.bpm, energyMean: a.energy });
    });
    return map.size > 0 ? map : undefined;
  } catch {
    return undefined;
  }
}

/**
 * [anySeed]: when the playing track's radio has nothing new left, seed from
 * the latest earlier track in the queue whose radio still might (the empty
 * queue watchdog, ensureAutoplay).
 */
function refillAutoplay(force = false, anySeed = false): Promise<void> {
  const { autoplay, autoplayQueueSize, repeat, queue, index } = usePlayer.getState();
  if (!autoplay || repeat !== 'off' || index < 0) return Promise.resolve();
  // A party's AutoPlay goes through the server (party/partySync.ts), never straight onto this queue.
  if (partyHooks?.inParty()) return Promise.resolve();
  const targetQueued = normalizeAutoplayQueueSize(autoplayQueueSize);
  const needed = targetQueued - queue.slice(index + 1).filter((e) => e.tier === 'autoplay').length;
  if (needed <= 0) return Promise.resolve();
  // Seeded from the playing track (or pivot anchor after repeated skips), not the queue's tail.
  const playing = queue[index]?.track;
  const pivot = pivotAnchorTrack;
  let seed = pivot ?? playing;
  if (seed && exhaustedSeeds.has(seed.videoId) && anySeed) {
    seed = queue
      .slice(0, index)
      .reverse()
      .find((e) => !exhaustedSeeds.has(e.track.videoId))?.track;
  }
  if (!playing || !seed || exhaustedSeeds.has(seed.videoId)) return Promise.resolve();
  if (!force && autoplaySeed === seed.videoId) return Promise.resolve();
  autoplaySeed = pivot ? null : seed.videoId;
  pivotAnchorTrack = null;
  const seedTrack = seed;
  const playingId = playing.videoId;
  refilling ??= (async () => {
    try {
      const appendExtra = (extra: Track[], sourceIdSuffix: string, label: string) => {
        const latest = usePlayer.getState();
        if (!extra.length) {
          exhaustedSeeds.add(seedTrack.videoId);
          return false;
        }
        const source: QueueSource = { title: `${seedTrack.title} Radio`, type: 'radio', id: `RDAMVM${sourceIdSuffix}` };
        if (latest.queue[latest.index]?.track.videoId !== playingId || !latest.autoplay) {
          autoplaySeed = null;
          return true;
        }
        usePlayer.setState({ queue: [...latest.queue, ...extra.map((t) => asEntry(t, 'autoplay', source))] });
        trackLog.i(`AutoPlay added ${extra.length} ${label} tracks from ${seedTrack.title}`, seedTrack.videoId);
        return true;
      };

      const tryBackupAutoplay = async (): Promise<boolean> => {
        if (!isTauriDesktop() || !useSources.getState().backupFallbackEnabled) return false;
        const parsed = parseBackupTrackVideoId(seedTrack.videoId);
        const candidates = await desktopApi
          .sourcesRelatedBackup(
            parsed?.sourceId ?? 'soundcloud',
            parsed?.trackId ?? seedTrack.videoId,
            seedTrack.title,
            artistLine(seedTrack),
          )
          .catch(() => []);
        const latest = usePlayer.getState();
        const existingIds = new Set(latest.queue.map((e) => e.track.videoId));
        const mapped = candidates
          .map(candidateToTrack)
          .filter((t) => !existingIds.has(t.videoId) && t.title.toLowerCase() !== seedTrack.title.toLowerCase())
          .slice(0, normalizeAutoplayQueueSize(latest.autoplayQueueSize));
        return appendExtra(mapped, seedTrack.videoId, 'backup');
      };

      if (seedTrack.videoId.startsWith('backup:')) {
        await tryBackupAutoplay();
        return;
      }

      const profile = await buildTasteProfile();
      const snapshotBefore = usePlayer.getState();
      let extra: Track[] = [];
      let resolvedSeed = seedTrack.videoId;
      try {
        const pool = await gatherCandidates({
          seed: seedTrack,
          sessionAnchor: lastCompletedTrack,
          existingTracks: snapshotBefore.queue.map((e) => e.track),
          targetCount: needed,
          profile,
        });
        const current = usePlayer.getState();
        const latestNeeded =
          normalizeAutoplayQueueSize(current.autoplayQueueSize) -
          current.queue.slice(current.index + 1).filter((e) => e.tier === 'autoplay').length;
        if (latestNeeded <= 0) return;

        const automixMeta = await readOptionalAutomixHints([
          seedTrack.videoId,
          ...pool.items.slice(0, 35).map((item) => item.track.videoId),
        ]);
        const ranked = selectSmartQueue({
          seed: seedTrack,
          sessionAnchor: lastCompletedTrack,
          existing: current.queue.map((e) => e.track),
          pool,
          profile,
          mode: current.autoplayMode,
          limit: latestNeeded,
          sessionSkippedArtists,
          automixMeta,
        });
        extra = ranked.map((r) => r.track);
        resolvedSeed = pool.resolvedSeedVideoId ?? seedTrack.videoId;
      } catch {
        // Fall through to backup related tracks below.
      }

      if (!extra.length && (await tryBackupAutoplay())) {
        return;
      }
      appendExtra(extra, resolvedSeed, `personalized (${usePlayer.getState().autoplayMode})`);
    } catch (error) {
      trackLog.w(`AutoPlay couldn't load the radio: ${String(error)}`, seedTrack.videoId);
      autoplaySeed = null;
    } finally {
      refilling = null;
    }
  })();
  return refilling;
}

/** How often an empty AutoPlay is asked for again while a track plays. */
const EMPTY_RETRY_MS = 15_000;
let lastEmptyRetry = 0;

/**
 * The watchdog for an AutoPlay that is on but has nothing after the playing
 * track. A top-up runs only when a track starts, so a radio that failed to
 * load (a network blip, the extension not ready yet), one dropped because the
 * track changed while it loaded, or a seed whose radio had nothing new left
 * the queue empty until the music stopped. Called as the track plays.
 */
function ensureAutoplay() {
  const { autoplay, repeat, queue, index, status } = usePlayer.getState();
  if (!autoplay || repeat !== 'off' || index < 0 || status !== 'playing' || partyHooks?.inParty()) return;
  if (index + 1 < queue.length || refilling) return;
  const now = Date.now();
  if (now - lastEmptyRetry < EMPTY_RETRY_MS) return;
  lastEmptyRetry = now;
  trackLog.i('AutoPlay is on but nothing is queued; asking for the radio again', queue[index]?.track.videoId ?? null);
  void refillAutoplay(true, true);
}

// ---- Crossfade ----------------------------------------------------------------------

/**
 * The fade is stepped by a timer, not requestAnimationFrame: Chrome stops
 * frames altogether in a background tab, or a window covered by another,
 * which is where music usually plays from. The new track then sat at volume
 * 0 under the old one's end, silent until the tab was looked at again.
 * Timers keep running there (at most a second apart), and each step works
 * the volumes out from the clock, so a late step only lands further along.
 */
const FADE_STEP_MS = 40;

let fade: { token: number; frame: number; pending: boolean } | null = null;

function cancelCrossfade(resumeLoopAudio = true) {
  // AutoMix's blend or preloaded next track goes the same way as a fade: the deck in front plays on.
  if (graph && (graph.dj.mixing || mixLoaded)) {
    mixLoaded = null;
    graph.dj.cancel(resumeLoopAudio);
    if (decks) silenceDeck(decks[1 - active]!);
  } else graph?.dj.cancel(resumeLoopAudio);
  if (!fade) return;
  clearTimeout(fade.frame);
  const wasPending = fade.pending;
  fade = null;
  if (!decks) return;
  // Whichever deck isn't in front stops; the one in front plays on at full volume.
  silenceDeck(decks[1 - active]!);
  decks[active]!.gain = 1;
  applyVolumes();
  if (wasPending) loadToken++;
}

/** Called as the track in front plays: within the crossfade length of its end, start the next one underneath. */
function maybeCrossfade() {
  const state = usePlayer.getState();
  if (
    !decks ||
    fade ||
    activeUpgradeCancel ||
    state.automix ||
    state.nowPlaying?.isLive ||
    !state.crossfadeSec ||
    state.status !== 'playing' ||
    bitPerfectBypassActive()
  ) {
    return;
  }
  const front = decks[active]!;
  const dur = front.audio.duration;
  const cur = front.audio.currentTime;
  const remaining = dur - cur;
  if (
    !Number.isFinite(dur) ||
    !Number.isFinite(cur) ||
    dur < Math.max(15, state.crossfadeSec + 4) ||
    cur < 2 ||
    remaining > state.crossfadeSec ||
    remaining < 1
  ) {
    return;
  }
  const plan = planNext(true);
  if (!plan || plan.kind !== 'index') return;

  const back = decks[1 - active]!;
  const entry = plan.queue[plan.index]!;
  if (!isYouTubeQueueTrack(entry.track.videoId)) return;
  const token = ++loadToken;
  fade = { token, frame: 0, pending: true };
  back.loadedTrackId = null;
  back.directUrlActive = false;
  back.gain = 0;
  applyVolumes();
  trackLog.i(`crossfading into the next track over ${Math.round(remaining)}s`, entry.track.videoId);

  back.engine
    .load(entry.track.videoId, { autoplay: true })
    .then(async (track) => {
      if (!fade || fade.token !== token || !decks) {
        silenceDeck(back);
        return;
      }
      if (back.audio.paused) {
        await back.audio.play().catch(() => {});
      }
      if (!fade || fade.token !== token || !decks) {
        silenceDeck(back);
        return;
      }
      if (back.audio.paused) {
        trackLog.w('crossfade incoming track stayed paused; aborting fade', entry.track.videoId);
        fade = null;
        back.gain = 1;
        silenceDeck(back);
        applyVolumes();
        if (front.audio.ended) void advance(true);
        return;
      }
      fade.pending = false;
      const from = front;
      const to = back;
      to.loadedTrackId = entry.track.videoId;
      // The new track is the one playing now, as far as everything else knows.
      active = 1 - active;
      usePlayer.setState((s) => ({ queue: plan.queue, index: plan.index, deck: s.deck + 1, status: 'playing' }));
      applyTrack(track, entry.track);
      afterTrackStarted();

      const length = Math.max(0.5, Math.min(from.audio.duration - from.audio.currentTime, usePlayer.getState().crossfadeSec)) * 1000;
      const started = performance.now();
      const step = () => {
        if (!fade || fade.token !== token) return;
        const t = Math.min(1, (performance.now() - started) / length);
        // Equal-power: the sum stays level through the middle.
        from.gain = Math.cos((t * Math.PI) / 2);
        to.gain = Math.sin((t * Math.PI) / 2);
        applyVolumes();
        if (t < 1 && !from.audio.ended) fade.frame = window.setTimeout(step, FADE_STEP_MS);
        else {
          fade = null;
          to.gain = 1;
          from.gain = 1;
          silenceDeck(from);
          applyVolumes();
        }
      };
      step();
    })
    .catch((error: unknown) => {
      if (!fade || fade.token !== token) return;
      trackLog.w(`crossfade load failed: ${String(error)}; the next track starts when this one ends`, entry.track.videoId);
      fade = null;
      back.gain = 1;
      silenceDeck(back);
      applyVolumes();
      // If the track in front already ended while this loaded, move on now.
      if (front.audio.ended) void advance(true);
    });
}

function applyTrack(track: LoadedTrack, from?: Track) {
  const nowPlaying: NowPlaying = {
    videoId: track.videoId,
    // YouTube Music metadata (from the queue) beats the video's own title.
    title: from?.title || track.title,
    // Auto-generated YouTube channels are named "Artist - Topic".
    artist: (from && artistNames(from)) || track.author.replace(/ - Topic$/, ''),
    artworkUrl: from?.thumbnail ?? track.thumbnails[0]?.url ?? null,
    durationSec: track.isLive ? 0 : track.durationSec || from?.durationSec || 0,
    isLive: Boolean(track.isLive),
    streamInfo: `${track.format} via ${track.client}`,
    stream: { ...track.stream, client: track.client },
  };
  usePlayer.setState({ nowPlaying, error: null });
  updateMediaSession(nowPlaying);
  followVideo();
}

/** A music video's picture follows the deck in front (playback/youtube/videoDeck.ts, loaded with the engine). */
function followVideo() {
  const deck = decks?.[active];
  if (!deck) return;
  void import('@/playback/youtube/videoDeck').then((m) => m.followVideo(deck.engine, deck.audio));
}

const endedListeners = new Set<() => void>();
/** Called when the track in front plays to its end, before the queue moves on; a repeat-one loop included. */
export function onTrackEnded(listener: () => void): () => void {
  endedListeners.add(listener);
  return () => endedListeners.delete(listener);
}

/** The elements' own events are the source of truth for play state; only the deck owning the active track speaks. */
function bindElement(deck: Deck, n: number) {
  const element = deck.audio;
  const inFront = () => active === n;
  const ownsActiveTrack = () => {
    if (!inFront()) return false;
    if (holding) return true;
    const currentVideoId = usePlayer.getState().nowPlaying?.videoId ?? null;
    return currentVideoId !== null && deck.loadedTrackId === currentVideoId;
  };
  const set = (status: PlayerStatus) => {
    if (!ownsActiveTrack() || holding) return;
    const curStatus = usePlayer.getState().status;
    if (curStatus === 'loading') return;
    if (curStatus === 'error' && status !== 'playing') return;
    usePlayer.setState({ status });
  };
  const engineRecovering = () => Boolean((deck.engine as { isRecovering?: boolean }).isRecovering);
  const scheduleStallWatchdog = () => {
    if (!ownsActiveTrack() || holding || engineRecovering() || element.paused || element.ended) return;
    if (deck.stallTimer) return;
    const startPos = Number.isFinite(element.currentTime) ? element.currentTime : 0;
    const vid = deck.loadedTrackId;
    deck.stallStartPos = startPos;
    deck.stallTimer = window.setTimeout(() => {
      deck.stallTimer = undefined;
      deck.stallStartPos = undefined;
      const st = usePlayer.getState();
      const curPos = Number.isFinite(element.currentTime) ? element.currentTime : 0;
      if (
        !ownsActiveTrack() ||
        holding ||
        engineRecovering() ||
        element.paused ||
        element.ended ||
        (st.status !== 'buffering' && st.status !== 'playing') ||
        Math.abs(curPos - startPos) >= 0.25 ||
        !vid ||
        st.index < 0 ||
        stallRecoveryAttempted.has(vid)
      ) {
        return;
      }
      if (stallRecoveryAttempted.size > 64) stallRecoveryAttempted.clear();
      stallRecoveryAttempted.add(vid);
      const resumeSec = st.nowPlaying?.isLive ? 0 : curPos;
      trackLog.w(`stream stalled at ${curPos.toFixed(1)}s for ${STALL_RECOVERY_MS / 1000}s; recovering`, vid);
      void startAt(st.index, { startSec: resumeSec, autoplay: true, isRecovery: true });
    }, STALL_RECOVERY_MS);
  };
  element.addEventListener('playing', () => {
    clearDeckStallTimer(deck);
    set('playing');
  });
  element.addEventListener('pause', () => {
    clearDeckStallTimer(deck);
    if (!element.ended && !engineRecovering()) set('paused');
  });
  element.addEventListener('waiting', () => {
    if (!engineRecovering()) {
      set('buffering');
      scheduleStallWatchdog();
    }
  });
  element.addEventListener('stalled', () => {
    if (!engineRecovering()) scheduleStallWatchdog();
  });
  element.addEventListener('error', () => {
    clearDeckStallTimer(deck);
    if (!ownsActiveTrack() || holding || engineRecovering()) return;
    const { nowPlaying, index, status } = usePlayer.getState();
    const vid = nowPlaying?.videoId ?? deck.loadedTrackId;
    const mediaMsg = element.error?.message || `Media error code ${element.error?.code ?? 0}`;
    if (vid && deck.directUrlActive && index >= 0 && !elementRecoveryAttempted.has(vid) && status !== 'error') {
      if (elementRecoveryAttempted.size > 64) elementRecoveryAttempted.clear();
      elementRecoveryAttempted.add(vid);
      const resumeSec = Number.isFinite(element.currentTime) ? element.currentTime : 0;
      trackLog.w(`direct audio error (${mediaMsg}); retrying stream at ${resumeSec.toFixed(1)}s`, vid);
      void startAt(index, { startSec: resumeSec, autoplay: true, isRecovery: true });
      return;
    }
    if (deck.directUrlActive) {
      trackLog.e(`stream failed: ${mediaMsg}`, vid);
      usePlayer.setState({ status: 'error', error: sanitizeUiErrorMessage(mediaMsg || 'Stream playback failed') });
    }
  });
  element.addEventListener('ended', () => {
    clearDeckStallTimer(deck);
    if (!ownsActiveTrack() || holding || engineRecovering()) return;
    const state = usePlayer.getState();
    if (state.status === 'loading') return;
    const vid = state.nowPlaying?.videoId ?? deck.loadedTrackId;
    const declaredDur = state.nowPlaying?.durationSec ?? 0;
    const mediaDur = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : 0;
    const expectedDur = Math.max(declaredDur, mediaDur);
    const pos = Number.isFinite(element.currentTime) ? element.currentTime : 0;
    const marginSec = Math.max(15, expectedDur * 0.12);
    const naturalMediaEnd =
      mediaDur > 0 &&
      pos >= mediaDur - 2 &&
      (declaredDur <= 0 || Math.abs(mediaDur - declaredDur) <= 12);
    const isPrematureEof =
      !state.nowPlaying?.isLive &&
      expectedDur >= 30 &&
      pos < expectedDur - marginSec &&
      !naturalMediaEnd;
    if (isPrematureEof && vid && state.index >= 0 && !prematureEndedRecoveryAttempted.has(vid)) {
      if (prematureEndedRecoveryAttempted.size > 64) prematureEndedRecoveryAttempted.clear();
      prematureEndedRecoveryAttempted.add(vid);
      if (fade?.pending) cancelCrossfade();
      trackLog.w(
        `stream ended prematurely at ${pos.toFixed(1)}s of ${expectedDur.toFixed(1)}s; recovering current track`,
        vid,
      );
      void startAt(state.index, { startSec: pos, autoplay: true, isRecovery: true });
      return;
    }
    endedListeners.forEach((listener) => listener());
    if (fade?.pending) cancelCrossfade();
    if (graph?.dj.forceHandoff()) return;
    void advance(true).then(intent);
  });
  element.addEventListener('timeupdate', () => {
    if (!ownsActiveTrack()) return;
    if (
      deck.stallTimer &&
      deck.stallStartPos !== undefined &&
      Math.abs((Number.isFinite(element.currentTime) ? element.currentTime : 0) - deck.stallStartPos) >= 0.25
    ) {
      clearDeckStallTimer(deck);
    }
    maybeCrossfade();
    ensureAutoplay();
  });
  for (const event of ['durationchange', 'ratechange', 'seeked'] as const) {
    element.addEventListener(event, () => {
      if (ownsActiveTrack()) updatePositionState();
    });
  }
  element.addEventListener('play', () => {
    if (!isTauriDesktop() && ownsActiveTrack() && 'mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'playing';
    }
  });
  element.addEventListener('pause', () => {
    if (!isTauriDesktop() && ownsActiveTrack() && !engineRecovering() && 'mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'paused';
    }
  });
}

// ---- Media Session (prompt §5.2 step 6) ---------------------------------------------

let handlersBound = false;

function updateMediaSession(track: NowPlaying | null) {
  // Desktop uses native Rust SMTC (souvlaki); registering WebView2 MediaSession causes duplicate pause events.
  if (isTauriDesktop() || !('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;
  if (!track) {
    session.metadata = null;
    return;
  }
  session.metadata = new MediaMetadata({
    title: track.title,
    artist: track.artist,
    artwork: track.artworkUrl
      ? [96, 256, 512].map((px) => ({ src: artworkAtPixels(track.artworkUrl!, px), sizes: `${px}x${px}` }))
      : [],
  });

  if (handlersBound) return;
  handlersBound = true;
  const handle = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // Not every browser knows every action.
    }
  };
  const player = () => usePlayer.getState();
  // Through the store, so a party hears about them like any other press.
  // A loop mix holds the elements paused while it plays: that's playing, for the keys.
  const sounding = () => graph?.dj.loopMixing || getAudio()?.paused === false;
  handle('play', () => !sounding() && player().togglePlay());
  handle('pause', () => sounding() && player().togglePlay());
  handle('seekto', (details) => {
    if (details.seekTime !== undefined) player().seek(details.seekTime);
  });
  handle('seekbackward', (details) => player().seek((getAudio()?.currentTime ?? 0) - (details.seekOffset ?? 10)));
  handle('seekforward', (details) => player().seek((getAudio()?.currentTime ?? 0) + (details.seekOffset ?? 10)));
  handle('previoustrack', () => player().previous());
  handle('nexttrack', () => player().next());
}

function updatePositionState() {
  const audio = getAudio();
  if (isTauriDesktop() || !audio || !('mediaSession' in navigator) || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate,
      position: Math.min(audio.currentTime, audio.duration),
    });
  } catch {
    // Position past duration during a seek; the next event corrects it.
  }
}

// ---- The party's door (party/partySync.ts): moves the player, reports nothing ----------

const PARTY_SOURCE: QueueSource = { title: 'Listen Together', type: 'queue' };

export const partyPlayer = {
  /** Puts the party's running order on the player at [index], at [startSec]; starts it only when [play]. */
  load(tracks: Track[], tiers: ('user' | 'autoplay')[], index: number, startSec: number, play: boolean): Promise<void> {
    canonical = null;
    usePlayer.setState({ queue: tracks.map((t, i) => asEntry(t, tiers[i] ?? 'user', PARTY_SOURCE)) });
    return startAt(index, { startSec, autoplay: play });
  },
  play(): void {
    const state = usePlayer.getState();
    if (castHooks?.isConnected()) {
      castHooks.play();
      usePlayer.setState({ status: 'playing' });
      return;
    }
    if (state.nativeActive) {
      const head = getPlayhead();
      const currentSec = head?.sec ?? state.nativePlayhead?.positionSec ?? 0;
      const durSec = state.nativePlayhead?.durationSec ?? state.nowPlaying?.durationSec ?? 0;
      const activeRate = bitPerfectBypassActive() ? 1 : state.playbackRate;
      void desktopApi.audioResume().catch((e: unknown) => trackLog.w(`party native resume failed: ${String(e)}`));
      usePlayer.setState({
        status: 'playing',
        nativePlayhead: {
          trackId: state.nowPlaying?.videoId ?? state.nativePlayhead?.trackId ?? null,
          positionSec: currentSec,
          durationSec: durSec,
          playbackRate: activeRate,
          updatedAtMs: performance.now(),
          paused: false,
        },
      });
      return;
    }
    const audio = getAudio();
    if (audio?.paused) void audio.play().catch((e: unknown) => trackLog.w(`party play() refused: ${String(e)}`));
  },
  pause(): void {
    const state = usePlayer.getState();
    if (castHooks?.isConnected()) {
      castHooks.pause();
      usePlayer.setState({ status: 'paused' });
      return;
    }
    if (state.nativeActive) {
      cancelQualityUpgrade();
      const head = getPlayhead();
      const currentSec = head?.sec ?? state.nativePlayhead?.positionSec ?? 0;
      const durSec = state.nativePlayhead?.durationSec ?? state.nowPlaying?.durationSec ?? 0;
      const activeRate = bitPerfectBypassActive() ? 1 : state.playbackRate;
      void desktopApi.audioPause().catch(() => {});
      usePlayer.setState({
        status: 'paused',
        nativePlayhead: {
          trackId: state.nowPlaying?.videoId ?? state.nativePlayhead?.trackId ?? null,
          positionSec: currentSec,
          durationSec: durSec,
          playbackRate: activeRate,
          updatedAtMs: performance.now(),
          paused: true,
        },
      });
      return;
    }
    const audio = getAudio();
    if (audio && !audio.paused) {
      cancelCrossfade();
      audio.pause();
    }
  },
  seekTo(seconds: number): void {
    const state = usePlayer.getState();
    const clamped = Math.max(0, seconds);
    if (castHooks?.isConnected()) {
      castHooks.seek(clamped);
      return;
    }
    if (state.nativeActive) {
      cancelQualityUpgrade();
      const durSec = state.nativePlayhead?.durationSec ?? state.nowPlaying?.durationSec ?? clamped;
      const bounded = durSec > 0 ? Math.min(clamped, durSec) : clamped;
      void desktopApi.audioSeek(bounded).catch(() => {});
      usePlayer.setState({
        nativePlayhead: {
          trackId: state.nowPlaying?.videoId ?? state.nativePlayhead?.trackId ?? null,
          positionSec: bounded,
          durationSec: durSec,
          playbackRate: bitPerfectBypassActive() ? 1 : state.playbackRate,
          updatedAtMs: performance.now(),
          paused: state.status !== 'playing',
        },
      });
      return;
    }
    const audio = getAudio();
    if (!audio) return;
    cancelCrossfade();
    audio.currentTime = clamped;
    updatePositionState();
  },
  /** Replaces everything after the playing track; the playing track is left alone. */
  setUpcoming(tracks: Track[], tiers: ('user' | 'autoplay')[]): void {
    const { queue, index } = usePlayer.getState();
    if (index < 0) return;
    usePlayer.setState({ queue: [...queue.slice(0, index + 1), ...tracks.map((t, i) => asEntry(t, tiers[i] ?? 'user', PARTY_SOURCE))] });
  },
};

if (typeof window !== 'undefined') {
  usePlayer.subscribe((state, prev) => {
    if (
      state.queue !== prev.queue ||
      state.index !== prev.index ||
      state.nowPlaying?.videoId !== prev.nowPlaying?.videoId ||
      state.nowPlaying?.durationSec !== prev.nowPlaying?.durationSec ||
      state.status !== prev.status
    ) {
      schedulePlaybackSessionSave();
    }
  });
  window.addEventListener('pagehide', flushPlaybackSession);
  window.addEventListener('beforeunload', flushPlaybackSession);
  window.setInterval(() => {
    if (usePlayer.getState().status === 'playing') {
      flushPlaybackSession();
    }
  }, SESSION_PLAYING_TICK_MS);
}

if (initialSession.nowPlaying) {
  updateMediaSession(initialSession.nowPlaying);
}
