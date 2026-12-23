import {
  artistNames,
  hasConflictingAlbums,
  isExactTitleMatch,
  queries as buildMatchQueries,
  score as scoreMatch,
  sharesArtist,
  withinSeconds,
  type MatchCandidate,
  type MatchTarget,
} from '@/data/match/trackMatcher';
import type { Track } from '@/data/music/types';
import {
  desktopApi,
  isTauriDesktop,
  type AddonConfig,
  type AudioDeviceInfo,
  type OutputMode,
  type RegisteredSourceStreamPayload,
  type SourceCandidateTrack,
} from '@/desktop/tauriBridge';
import { isExclusiveOutputMode } from '@/desktop/bitPerfectMode';
import type { StreamingQuality } from '@/state/player';
import { addonHasLosslessCapability, useSources } from '@/state/sources';

const JIOSAAVN_MAX_DRIFT_SEC = 2;
const PREFETCH_TTL_MS = 4 * 60 * 1000;
const PREFETCH_MAX_ENTRIES = 16;
const PREFETCH_QUEUE_DEPTH = 3;

export interface ReplacementResolveOptions {
  streamingQuality: StreamingQuality;
  outputMode: OutputMode;
  activeDevice: AudioDeviceInfo | null;
  shouldCancel?: () => boolean;
  maxQueriesPerSource?: number;
  timeoutMs?: number;
}

export interface ResolvedPlaybackSource {
  payload: RegisteredSourceStreamPayload;
  candidate: SourceCandidateTrack;
}

interface PrefetchCacheEntry {
  value: ResolvedPlaybackSource;
  expiresAtMs: number;
}

const prefetchedSources = new Map<string, PrefetchCacheEntry>();
const prefetchInFlight = new Set<string>();
let prefetchEpoch = 0;

function prefetchKey(trackId: string, quality: StreamingQuality): string {
  return `${trackId}::${quality}`;
}

export function clearPrefetchedSources(): void {
  prefetchEpoch += 1;
  prefetchedSources.clear();
  prefetchInFlight.clear();
}

export function getPrefetchedSource(
  trackId: string,
  quality: StreamingQuality,
): ResolvedPlaybackSource | null {
  const key = prefetchKey(trackId, quality);
  const entry = prefetchedSources.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAtMs) {
    prefetchedSources.delete(key);
    return null;
  }
  return entry.value;
}

function storePrefetchedSource(
  trackId: string,
  quality: StreamingQuality,
  value: ResolvedPlaybackSource,
): void {
  const now = Date.now();
  if (prefetchedSources.size >= PREFETCH_MAX_ENTRIES) {
    for (const [k, entry] of prefetchedSources) {
      if (entry.expiresAtMs <= now) prefetchedSources.delete(k);
    }
    if (prefetchedSources.size >= PREFETCH_MAX_ENTRIES) {
      const oldest = prefetchedSources.keys().next().value;
      if (oldest) prefetchedSources.delete(oldest);
    }
  }
  prefetchedSources.set(prefetchKey(trackId, quality), {
    value,
    expiresAtMs: now + PREFETCH_TTL_MS,
  });
}

/**
 * Reports whether the active desktop audio route carries lossless PCM without
 * lossy Bluetooth re-encoding. Used for diagnostics; never locks out addons.
 */
export function hasLosslessOutputCapability(
  outputMode: OutputMode,
  activeDevice: AudioDeviceInfo | null,
): boolean {
  if (isExclusiveOutputMode(outputMode)) return true;
  if (!activeDevice) return true;
  return activeDevice.kind !== 'bluetooth';
}

export function buildMatchTargetFromTrack(track: Track): MatchTarget {
  return {
    title: track.title,
    artist: track.artists.map((a) => a.name).filter(Boolean).join(', '),
    durationSec: track.durationSec ?? null,
    album: track.album?.name ?? null,
    isExplicit: track.explicit,
    isVideo: false,
  };
}

export function toMatchCandidate(candidate: SourceCandidateTrack): MatchCandidate {
  return {
    title: candidate.title,
    artist: candidate.artist,
    durationSec: candidate.durationSec,
    album: candidate.album,
    explicit: candidate.explicit,
  };
}

/**
 * Enforces ReChord's strict JioSaavn verification: exact normalized title +
 * version markers, shared artist, no conflicting albums, and max 2 s drift.
 */
export function filterJioSaavnCandidates(
  candidates: SourceCandidateTrack[],
  target: MatchTarget,
  toleranceSec: number,
): SourceCandidateTrack[] {
  const wantedArtist = target.artist?.trim() ?? '';
  if (!wantedArtist || target.durationSec == null || target.durationSec <= 0) {
    return [];
  }
  const identityMatched = candidates.filter((cand) => {
    const artist = cand.artist.trim();
    if (!artist || artist.toLowerCase() === 'unknown artist') return false;
    const matchCand = toMatchCandidate(cand);
    return isExactTitleMatch(matchCand, target) && sharesArtist(wantedArtist, artist);
  });
  if (!identityMatched.length) return [];
  if (hasConflictingAlbums(identityMatched.map(toMatchCandidate), target)) {
    return [];
  }
  const maxDrift = Math.min(toleranceSec, JIOSAAVN_MAX_DRIFT_SEC);
  return identityMatched.filter((cand) => withinSeconds(toMatchCandidate(cand), target, maxDrift));
}

/**
 * Picks the highest-scoring candidate matching [target] that obeys [toleranceSec],
 * shares an artist credit when known, and rejects short preview clips.
 */
export function pickMatchingCandidate(
  candidates: SourceCandidateTrack[],
  target: MatchTarget,
  toleranceSec: number,
  options?: { preferLossless?: boolean; allowAtmos?: boolean },
): SourceCandidateTrack | null {
  let winner: SourceCandidateTrack | null = null;
  let winnerScore = -Infinity;
  const wantedArtist = target.artist?.trim() ?? '';
  const mustShareArtist = artistNames(wantedArtist).length > 0;
  const preferLossless = options?.preferLossless ?? false;
  const allowAtmos = options?.allowAtmos ?? false;

  for (const cand of candidates) {
    if (!allowAtmos && cand.dolbyAtmos) continue;

    if (
      target.durationSec != null &&
      target.durationSec > 45 &&
      cand.durationSec != null &&
      cand.durationSec > 0 &&
      cand.durationSec <= 35
    ) {
      continue;
    }

    if (
      mustShareArtist &&
      !sharesArtist(wantedArtist, cand.artist) &&
      !sharesArtist(wantedArtist, cand.title)
    ) {
      continue;
    }

    const matchCand = toMatchCandidate(cand);
    const points = scoreMatch(matchCand, target);
    if (points === null) continue;

    if (
      target.durationSec != null &&
      target.durationSec > 0 &&
      cand.durationSec != null &&
      cand.durationSec > 0
    ) {
      if (!withinSeconds(matchCand, target, toleranceSec)) continue;
    }

    const qualityBonus = preferLossless ? (cand.hiRes ? 12 : cand.lossless ? 8 : 0) : 0;
    const total = points + qualityBonus;
    if (total > winnerScore) {
      winnerScore = total;
      winner = cand;
    }
  }
  return winner;
}

function shouldTryAddon(addon: AddonConfig, opts: ReplacementResolveOptions): boolean {
  if (!addon.enabled) return false;
  // ReChord v1.30.1 unlocks checkValidLossless so addons work on every output device.
  if (opts.streamingQuality === 'normal' && addonHasLosslessCapability(addon)) {
    return false;
  }
  return true;
}

export function listEligibleSourceIds(opts: ReplacementResolveOptions): string[] {
  const { addons, jiosaavnEnabled } = useSources.getState();
  const ids: string[] = [];
  for (const addon of addons) {
    if (shouldTryAddon(addon, opts)) ids.push(addon.id);
  }
  if (jiosaavnEnabled) {
    ids.push('jiosaavn');
  }
  return ids;
}

function withOptionalTimeout<T>(promise: Promise<T>, timeoutMs?: number): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Source lookup timed out')), timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function resolveCandidatePlaybackSource(
  candidate: SourceCandidateTrack,
  streamingQuality: StreamingQuality = 'lossless',
): Promise<ResolvedPlaybackSource | null> {
  if (!isTauriDesktop()) return null;
  try {
    const payload = await desktopApi.sourcesResolveCandidate(candidate, streamingQuality);
    return { payload, candidate };
  } catch {
    return null;
  }
}

async function walkSourcesForTrack(
  track: Track,
  candidateSourceIds: readonly string[],
  toleranceSec: number,
  opts: ReplacementResolveOptions,
): Promise<ResolvedPlaybackSource | null> {
  if (!candidateSourceIds.length) return null;

  const target = buildMatchTargetFromTrack(track);
  const queryList = buildMatchQueries(target);
  const primaryQuery = queryList[0] ?? `${track.title} ${target.artist ?? ''}`.trim();
  if (!primaryQuery) return null;

  const maxQueries = Math.max(1, opts.maxQueriesPerSource ?? 2);
  const queriesToRun = queryList.length ? queryList.slice(0, maxQueries) : [primaryQuery];
  const wantsLossless = opts.streamingQuality === 'lossless';

  const runWalk = async (): Promise<ResolvedPlaybackSource | null> => {
    let bestLossyFallback: ResolvedPlaybackSource | null = null;

    for (let sourceIndex = 0; sourceIndex < candidateSourceIds.length; sourceIndex += 1) {
      const sourceId = candidateSourceIds[sourceIndex]!;
      const isJioSaavn = sourceId === 'jiosaavn';
      const sourceQueries =
        isJioSaavn && target.artist?.trim()
          ? queriesToRun.slice(0, 1)
          : queriesToRun;

      for (const q of sourceQueries) {
        if (opts.shouldCancel?.()) return null;
        let candidates: SourceCandidateTrack[] = [];
        try {
          candidates = await desktopApi.sourcesSearchSource(
            sourceId,
            q,
            track.title,
            target.artist ?? null,
            opts.streamingQuality,
          );
        } catch {
          continue;
        }
        if (opts.shouldCancel?.()) return null;

        const filtered = isJioSaavn
          ? filterJioSaavnCandidates(candidates, target, toleranceSec)
          : candidates;
        const best = pickMatchingCandidate(filtered, target, toleranceSec, {
          preferLossless: wantsLossless,
          allowAtmos: false,
        });
        if (!best) continue;

        try {
          const payload = await desktopApi.sourcesResolveCandidate(best, opts.streamingQuality);
          if (opts.shouldCancel?.()) return null;
          if (payload.stream.dolbyAtmos) continue;

          const resolved: ResolvedPlaybackSource = { payload, candidate: best };
          const hasRemainingAddon = candidateSourceIds
            .slice(sourceIndex + 1)
            .some((nextId) => nextId !== 'jiosaavn' && nextId !== 'soundcloud');
          if (!wantsLossless || payload.stream.lossless || !hasRemainingAddon) {
            return resolved;
          }
          // Hold a lossy transcode as fallback while checking remaining lossless addons.
          if (!bestLossyFallback) {
            bestLossyFallback = resolved;
          }
          break;
        } catch {
          continue;
        }
      }
    }
    return bestLossyFallback;
  };

  return withOptionalTimeout(runWalk(), opts.timeoutMs).catch(() => null);
}

/**
 * Walks configured sources in priority order (enabled user Addons, then JioSaavn if opted in)
 * and resolves the first recording matching [track] within the configured tolerance.
 * Returns null when no higher-priority source yields a match, allowing fallback to YouTube Music.
 */
export async function resolveReplacementSource(
  track: Track,
  opts: ReplacementResolveOptions,
): Promise<ResolvedPlaybackSource | null> {
  if (!isTauriDesktop()) return null;
  if (opts.shouldCancel?.()) return null;

  const sources = useSources.getState();
  if (!sources.loaded) {
    await sources.loadFromBackend().catch(() => {});
  }
  if (opts.shouldCancel?.()) return null;

  const { trackLengthToleranceSec } = useSources.getState();
  const candidateSourceIds = listEligibleSourceIds(opts);
  return walkSourcesForTrack(track, candidateSourceIds, trackLengthToleranceSec, opts);
}

/**
 * Prefetches up to 3 upcoming tracks in the queue into the look-ahead cache so
 * lossless tracks start immediately on queue advance.
 */
export async function prefetchUpcomingSources(
  tracks: readonly Track[],
  opts: Omit<ReplacementResolveOptions, 'shouldCancel' | 'timeoutMs'>,
): Promise<void> {
  if (!isTauriDesktop() || !tracks.length) return;
  const sources = useSources.getState();
  if (!sources.loaded) {
    await sources.loadFromBackend().catch(() => {});
  }
  const eligible = listEligibleSourceIds(opts);
  if (!eligible.length) return;

  const myEpoch = prefetchEpoch;
  const upcoming = tracks
    .filter(
      (t) =>
        t.videoId &&
        !t.videoId.startsWith('local:') &&
        !t.videoId.startsWith('remote:') &&
        !t.videoId.startsWith('backup:'),
    )
    .slice(0, PREFETCH_QUEUE_DEPTH);

  for (const track of upcoming) {
    if (myEpoch !== prefetchEpoch) return;
    const key = prefetchKey(track.videoId, opts.streamingQuality);
    if (getPrefetchedSource(track.videoId, opts.streamingQuality) || prefetchInFlight.has(key)) {
      continue;
    }
    prefetchInFlight.add(key);
    try {
      const resolved = await resolveReplacementSource(track, {
        ...opts,
        maxQueriesPerSource: 1,
        timeoutMs: 12_000,
        shouldCancel: () => myEpoch !== prefetchEpoch,
      });
      if (resolved && myEpoch === prefetchEpoch) {
        storePrefetchedSource(track.videoId, opts.streamingQuality, resolved);
      }
    } finally {
      prefetchInFlight.delete(key);
    }
  }
}

/**
 * Resolves a lossless addon stream permitted for offline downloads (honoring
 * each addon's `allowDownloads` flag while bypassing `checkValidLossless`).
 */
export async function resolveDownloadSource(
  track: Track,
  opts?: { timeoutMs?: number },
): Promise<ResolvedPlaybackSource | null> {
  if (!isTauriDesktop()) return null;
  const sources = useSources.getState();
  if (!sources.loaded) {
    await sources.loadFromBackend().catch(() => {});
  }
  const { addons, trackLengthToleranceSec } = useSources.getState();
  const downloadSourceIds = addons
    .filter((a) => a.enabled && a.allowDownloads)
    .map((a) => a.id);
  if (!downloadSourceIds.length) return null;

  return walkSourcesForTrack(track, downloadSourceIds, trackLengthToleranceSec, {
    streamingQuality: 'lossless',
    outputMode: 'shared',
    activeDevice: null,
    maxQueriesPerSource: 2,
    timeoutMs: opts?.timeoutMs ?? 20_000,
  });
}

export function isYouTubeVideoId(id: string): boolean {
  return /^[A-Za-z0-9_-]{11}$/.test(id);
}

/**
 * Emergency backup resolver when YouTube Music is unavailable or refuses all clients.
 * Tries untried enabled addons, then yt-dlp for exact YouTube video IDs, then SoundCloud and JioSaavn.
 */
export async function resolveBackupPlaybackSource(
  track: Track,
  opts: ReplacementResolveOptions & { excludeSourceIds?: ReadonlySet<string> },
): Promise<ResolvedPlaybackSource | null> {
  if (!isTauriDesktop()) return null;
  if (opts.shouldCancel?.()) return null;

  const sources = useSources.getState();
  if (!sources.loaded) {
    await sources.loadFromBackend().catch(() => {});
  }
  const latestSources = useSources.getState();
  if (!latestSources.backupFallbackEnabled || opts.shouldCancel?.()) return null;

  const skip = opts.excludeSourceIds ?? new Set<string>();
  const backupTolerance = Math.max(latestSources.trackLengthToleranceSec, 15);
  const addonIds = listEligibleSourceIds(opts).filter(
    (id) => id !== 'jiosaavn' && id !== 'soundcloud' && !skip.has(id),
  );
  if (addonIds.length > 0) {
    const addonMatch = await walkSourcesForTrack(track, addonIds, backupTolerance, opts);
    if (addonMatch) return addonMatch;
    if (opts.shouldCancel?.()) return null;
  }

  if (isYouTubeVideoId(track.videoId) && !skip.has('ytdlp')) {
    try {
      const ytdlpTimeoutMs = Math.max(opts.timeoutMs ?? 25_000, 25_000);
      const payload = await withOptionalTimeout(
        desktopApi.sourcesResolveYtdlpVideo(track.videoId),
        ytdlpTimeoutMs,
      );
      if (opts.shouldCancel?.()) return null;
      const artist = track.artists.map((a) => a.name).filter(Boolean).join(', ');
      const candidate: SourceCandidateTrack = {
        id: track.videoId,
        sourceId: 'ytdlp',
        sourceName: 'yt-dlp',
        title: track.title,
        artist,
        album: track.album?.name ?? null,
        durationSec: track.durationSec ?? null,
        explicit: Boolean(track.explicit),
        artworkUrl: null,
        streamUrl: payload.stream.url,
        headers: payload.stream.headers,
        mimeType: payload.stream.mimeType,
        format: payload.stream.format,
        codec: payload.stream.codec,
        bitrateKbps: payload.stream.bitrateKbps,
        sampleRateHz: payload.stream.sampleRateHz,
        bitDepth: payload.stream.bitDepth,
        lossless: payload.stream.lossless,
        transport: payload.stream.transport,
        hiRes: payload.stream.hiRes,
        dolbyAtmos: payload.stream.dolbyAtmos,
        qualityLabel: payload.stream.qualityLabel,
      };
      return { payload, candidate };
    } catch {
      if (opts.shouldCancel?.()) return null;
    }
  }

  const builtIns = ['soundcloud', 'jiosaavn'].filter((id) => !skip.has(id));
  return walkSourcesForTrack(track, builtIns, backupTolerance, opts);
}

export function extensionForResolvedStream(payload: RegisteredSourceStreamPayload): string | null {
  const stream = payload.stream;
  const codec = stream.codec?.trim().toLowerCase();
  if (codec === 'flac' || codec === 'wav' || codec === 'aiff' || codec === 'mp3') return codec;
  const fmt = stream.format?.trim().toLowerCase();
  if (fmt && fmt !== 'dash' && fmt !== 'hls') return fmt;
  const mime = stream.mimeType?.toLowerCase() ?? '';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mp4') || mime.includes('aac') || mime.includes('alac')) return 'm4a';
  if (mime.includes('mpeg')) return 'mp3';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('opus') || mime.includes('webm')) return 'webm';
  return null;
}
