import { best } from '@/data/match/trackMatcher';
import { fetchRadio, fetchRelatedTracks, searchSongs, type RelatedResult } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import { isTauriDesktop } from '@/desktop/tauriBridge';
import { getBridge } from '@/extension/bridge';
import { artistLine, isSameRecording, type Candidate } from '@/playback/queue/builder';
import type { TasteProfile } from './tasteProfile';
import { extractArtistKeys } from './tasteStore';

export type CandidateSourceTag = 'primary_radio' | 'related' | 'session_anchor' | 'familiar_recall';

export interface CandidateOrigin {
  track: Track;
  isVideo: boolean;
  sources: Set<CandidateSourceTag>;
  primaryRank: number | null;
  anchorRank: number | null;
}

export interface CandidatePool {
  items: CandidateOrigin[];
  seedIsVideo: boolean;
  similarArtists: Set<string>;
  vibeArtists: Set<string>;
  resolvedSeedVideoId: string | null;
}

const SECONDARY_TIMEOUT_MS = 1600;
const FAMILIAR_RECALL_COOLDOWN_MS = 12 * 60 * 60 * 1000;

function isYouTubeVideoId(videoId: string): boolean {
  return (
    Boolean(videoId) &&
    !videoId.startsWith('local:') &&
    !videoId.startsWith('spotify:') &&
    !videoId.startsWith('webdav:') &&
    !videoId.startsWith('smb:')
  );
}

function samePrimaryArtist(a: Track, b: Track): boolean {
  const left = extractArtistKeys(artistLine(a));
  const right = new Set(extractArtistKeys(artistLine(b)));
  return left.some((name) => right.has(name));
}

function withSoftTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, timeoutMs);
    promise
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

async function resolvePlayableSeed(
  seed: Track,
  sessionAnchor: Track | null,
  profile: TasteProfile,
): Promise<string | null> {
  if (isYouTubeVideoId(seed.videoId)) return seed.videoId;

  if (isTauriDesktop() || getBridge()) {
    const query = [seed.title, artistLine(seed)].filter((s) => s.trim()).join(' ');
    if (query) {
      try {
        const hits = await withSoftTimeout(searchSongs(query), SECONDARY_TIMEOUT_MS, [] as Track[]);
        if (hits.length > 0) {
          const picked = best(
            hits.map((h) => ({
              title: h.title,
              artist: artistLine(h),
              durationSec: h.durationSec,
              album: h.album?.name ?? null,
              explicit: h.explicit,
              track: h,
            })),
            {
              title: seed.title,
              artist: artistLine(seed),
              durationSec: seed.durationSec,
              album: seed.album?.name ?? null,
            },
          );
          const matched = picked?.track ?? hits[0]!;
          if (isYouTubeVideoId(matched.videoId)) return matched.videoId;
        }
      } catch {
        // Fall through to session anchor or top favorite seed below.
      }
    }
  }

  if (sessionAnchor && isYouTubeVideoId(sessionAnchor.videoId)) return sessionAnchor.videoId;
  const fallbackFav = profile.favoriteCandidates.find((t) => isYouTubeVideoId(t.videoId));
  return fallbackFav?.videoId ?? null;
}

function collectFamiliarRecall(
  vibeArtists: ReadonlySet<string>,
  profile: TasteProfile,
  nowMs: number,
): Candidate[] {
  if (vibeArtists.size === 0) return [];

  const out: Candidate[] = [];
  for (const track of profile.favoriteCandidates) {
    if (!isYouTubeVideoId(track.videoId)) continue;
    if (profile.blockedTrackIds.has(track.videoId)) continue;
    const lastPlayed = profile.recentPlayedAt.get(track.videoId) ?? 0;
    if (lastPlayed > 0 && nowMs - lastPlayed < FAMILIAR_RECALL_COOLDOWN_MS) continue;

    const artists = extractArtistKeys(artistLine(track));
    if (!artists.some((a) => vibeArtists.has(a))) continue;

    out.push({ track, isVideo: false });
    if (out.length >= 25) break;
  }
  return out;
}

/**
 * Retrieves multi-source AutoPlay candidates (primary radio, YouTube Related tab,
 * on-vibe session-anchor radio, and on-vibe user favorite recall) with bounded latency.
 */
export async function gatherCandidates(params: {
  seed: Track;
  sessionAnchor: Track | null;
  existingTracks: readonly Track[];
  targetCount: number;
  profile: TasteProfile;
  nowMs?: number;
}): Promise<CandidatePool> {
  const { seed, sessionAnchor, existingTracks, targetCount, profile, nowMs = Date.now() } = params;
  const resolvedSeedVideoId = await resolvePlayableSeed(seed, sessionAnchor, profile);

  if (!resolvedSeedVideoId) {
    return {
      items: [],
      seedIsVideo: false,
      similarArtists: new Set<string>(),
      vibeArtists: new Set<string>(),
      resolvedSeedVideoId: null,
    };
  }

  const radioTarget = targetCount + Math.max(10, Math.min(existingTracks.length, 30));
  const useAnchor =
    sessionAnchor !== null &&
    isYouTubeVideoId(sessionAnchor.videoId) &&
    sessionAnchor.videoId !== resolvedSeedVideoId &&
    !samePrimaryArtist(seed, sessionAnchor);

  const primaryPromise = fetchRadio(resolvedSeedVideoId, radioTarget);
  const relatedPromise = withSoftTimeout<RelatedResult>(
    fetchRelatedTracks(resolvedSeedVideoId),
    SECONDARY_TIMEOUT_MS,
    { candidates: [], similarArtists: [] },
  );
  const anchorPromise = useAnchor
    ? withSoftTimeout(fetchRadio(sessionAnchor!.videoId, 16), SECONDARY_TIMEOUT_MS, { candidates: [], seedIsVideo: false })
    : Promise.resolve(null);

  const [primary, related, anchor] = await Promise.all([primaryPromise, relatedPromise, anchorPromise]);

  const similarArtists = new Set<string>();
  const vibeArtists = new Set<string>(extractArtistKeys(artistLine(seed)));

  for (const rawArtist of related.similarArtists) {
    const lower = rawArtist.toLowerCase();
    similarArtists.add(lower);
    vibeArtists.add(lower);
    for (const key of extractArtistKeys(rawArtist)) {
      vibeArtists.add(key);
    }
  }
  for (const cand of [...primary.candidates, ...related.candidates]) {
    for (const key of extractArtistKeys(artistLine(cand.track))) {
      vibeArtists.add(key);
    }
  }

  const items: CandidateOrigin[] = [];

  const mergeCandidate = (
    candidate: Candidate,
    source: CandidateSourceTag,
    rank: number | null,
  ) => {
    const existing = items.find((item) => isSameRecording(item.track, candidate.track));
    if (existing) {
      existing.sources.add(source);
      if (source === 'primary_radio' && existing.primaryRank === null) existing.primaryRank = rank;
      if (source === 'session_anchor' && existing.anchorRank === null) existing.anchorRank = rank;
      return;
    }
    items.push({
      track: candidate.track,
      isVideo: candidate.isVideo,
      sources: new Set([source]),
      primaryRank: source === 'primary_radio' ? rank : null,
      anchorRank: source === 'session_anchor' ? rank : null,
    });
  };

  primary.candidates.forEach((cand, idx) => mergeCandidate(cand, 'primary_radio', idx));
  related.candidates.forEach((cand) => mergeCandidate(cand, 'related', null));

  // Only fold in session-anchor candidates that belong to the active track's vibe neighborhood.
  if (anchor?.candidates.length) {
    const anchorAligned = sessionAnchor
      ? extractArtistKeys(artistLine(sessionAnchor)).some((a) => vibeArtists.has(a))
      : false;
    anchor.candidates.forEach((cand, idx) => {
      const candAligned = extractArtistKeys(artistLine(cand.track)).some((a) => vibeArtists.has(a));
      if (anchorAligned || candAligned) {
        mergeCandidate(cand, 'session_anchor', idx);
      }
    });
  }

  const familiar = collectFamiliarRecall(vibeArtists, profile, nowMs);
  familiar.forEach((cand) => mergeCandidate(cand, 'familiar_recall', null));

  return {
    items,
    seedIsVideo: primary.seedIsVideo,
    similarArtists,
    vibeArtists,
    resolvedSeedVideoId,
  };
}
