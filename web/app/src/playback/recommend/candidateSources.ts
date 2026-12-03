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
  seed: Track,
  sessionAnchor: Track | null,
  similarArtists: ReadonlySet<string>,
  profile: TasteProfile,
  nowMs: number,
): Candidate[] {
  const seedArtists = new Set(extractArtistKeys(artistLine(seed)));
  const anchorArtists = sessionAnchor ? new Set(extractArtistKeys(artistLine(sessionAnchor))) : new Set<string>();
  const coocArtists = new Set<string>();

  for (const a of [...seedArtists, ...anchorArtists]) {
    const neighbors = profile.cooccurrence[a];
    if (!neighbors) continue;
    for (const [neighbor, weight] of Object.entries(neighbors)) {
      if (weight >= 1) coocArtists.add(neighbor);
    }
  }

  const out: Candidate[] = [];
  for (const track of profile.favoriteCandidates) {
    if (!isYouTubeVideoId(track.videoId)) continue;
    if (profile.blockedTrackIds.has(track.videoId)) continue;
    const lastPlayed = profile.recentPlayedAt.get(track.videoId) ?? 0;
    if (lastPlayed > 0 && nowMs - lastPlayed < FAMILIAR_RECALL_COOLDOWN_MS) continue;

    const artists = extractArtistKeys(artistLine(track));
    const matchesVibe =
      artists.some((a) => seedArtists.has(a) || anchorArtists.has(a) || similarArtists.has(a) || coocArtists.has(a)) ||
      (artists.length > 0 && (profile.artistScores.get(artists[0]!) ?? 0) >= 0.45);
    if (!matchesVibe) continue;

    out.push({ track, isVideo: false });
    if (out.length >= 25) break;
  }
  return out;
}

/**
 * Retrieves multi-source AutoPlay candidates (primary radio, YouTube Related tab,
 * session-anchor radio, and user favorite recall) with bounded latency.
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

  const similarArtists = new Set<string>(related.similarArtists.map((name) => name.toLowerCase()));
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
  anchor?.candidates.forEach((cand, idx) => mergeCandidate(cand, 'session_anchor', idx));

  const familiar = collectFamiliarRecall(seed, sessionAnchor, similarArtists, profile, nowMs);
  familiar.forEach((cand) => mergeCandidate(cand, 'familiar_recall', null));

  return {
    items,
    seedIsVideo: primary.seedIsVideo,
    similarArtists,
    resolvedSeedVideoId,
  };
}
