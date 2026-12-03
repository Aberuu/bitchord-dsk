import type { Track } from '@/data/music/types';
import {
  artistLine,
  isSameRecording,
  PER_ARTIST_LIMIT,
  SEED_ARTIST_LIMIT,
} from '@/playback/queue/builder';
import type { CandidateOrigin, CandidatePool } from './candidateSources';
import type { TasteProfile } from './tasteProfile';
import { extractArtistKeys, trackSignature, type AutoplayMode } from './tasteStore';

export interface SonicHint {
  bpm: number;
  energyMean: number;
}

export interface RankedCandidate {
  track: Track;
  score: number;
  isFamiliar: boolean;
  reason: string;
}

export interface RankOptions {
  seed: Track;
  sessionAnchor: Track | null;
  existing: readonly Track[];
  pool: CandidatePool;
  profile: TasteProfile;
  mode: AutoplayMode;
  limit: number;
  sessionSkippedArtists?: ReadonlySet<string>;
  automixMeta?: ReadonlyMap<string, SonicHint>;
  nowMs?: number;
  random?: () => number;
}

const HOUR_MS = 60 * 60 * 1000;
const ARTIST_SPACING_WINDOW = 3;

const TARGET_FAMILIAR_RATIO: Record<AutoplayMode, number> = {
  familiar: 0.55,
  balanced: 0.3,
  discovery: 0.1,
};

const ARTIST_AFFINITY_WEIGHT: Record<AutoplayMode, number> = {
  familiar: 16,
  balanced: 11,
  discovery: 6,
};

const FAMILIAR_TRACK_BONUS: Record<AutoplayMode, number> = {
  familiar: 8,
  balanced: 4,
  discovery: -5,
};

function bestArtistValue(artists: readonly string[], map: ReadonlyMap<string, number>, fallback = 0): number {
  let bestVal = fallback;
  let found = false;
  for (const artist of artists) {
    const val = map.get(artist);
    if (val === undefined) continue;
    if (!found || val > bestVal) {
      bestVal = val;
      found = true;
    }
  }
  return found ? bestVal : fallback;
}

function tempoCompatibilityBonus(seedBpm: number, candBpm: number): number {
  if (seedBpm <= 0 || candBpm <= 0) return 0;
  const ratio = Math.max(seedBpm, candBpm) / Math.min(seedBpm, candBpm);
  const direct = Math.min(Math.abs(ratio - 1), Math.abs(ratio - 2));
  if (direct <= 0.05) return 5;
  if (direct <= 0.12) return 2;
  if (direct >= 0.32) return -3;
  return 0;
}

interface ScoredItem {
  origin: CandidateOrigin;
  artists: string[];
  score: number;
  isFamiliar: boolean;
  reason: string;
}

/**
 * Scores a single candidate across session context, user affinity, behavioral
 * signals, time-of-day habits, optional AutoMix sonic hints, and freshness.
 */
export function scoreCandidate(
  origin: CandidateOrigin,
  opts: Pick<RankOptions, 'seed' | 'sessionAnchor' | 'pool' | 'profile' | 'mode' | 'sessionSkippedArtists' | 'automixMeta' | 'nowMs'>,
): ScoredItem {
  const { seed, sessionAnchor, pool, profile, mode, sessionSkippedArtists, automixMeta, nowMs = Date.now() } = opts;
  const { track } = origin;
  const artists = extractArtistKeys(artistLine(track));
  const seedArtists = new Set(extractArtistKeys(artistLine(seed)));
  const anchorArtists = sessionAnchor ? new Set(extractArtistKeys(artistLine(sessionAnchor))) : new Set<string>();

  // 1. Context & multi-source consensus (0..56): primary vibe stays authoritative.
  let contextScore = 0;
  if (origin.primaryRank !== null) {
    contextScore += 36 * Math.exp(-origin.primaryRank / 20);
  }
  if (origin.sources.has('related')) {
    contextScore += 16;
  }
  if (origin.sources.has('session_anchor')) {
    const rankFactor = origin.anchorRank !== null ? Math.exp(-origin.anchorRank / 20) : 0.7;
    contextScore += 10 * rankFactor;
  }
  if (origin.sources.size >= 2) {
    contextScore += 10;
  }
  if (artists.some((a) => pool.similarArtists.has(a))) {
    contextScore += 8;
  }
  contextScore = Math.min(56, contextScore);

  // 2. Personal taste affinity (re-ranks within the active vibe)
  const affinityNorm = bestArtistValue(artists, profile.artistScores, 0);
  let affinityScore = affinityNorm * ARTIST_AFFINITY_WEIGHT[mode];

  const sig = trackSignature(track.title, artistLine(track));
  const isKnownTrack =
    profile.familiarTrackIds.has(track.videoId) || (sig.length > 0 && profile.familiarTrackKeys.has(sig));
  const isFamiliar = isKnownTrack || affinityNorm >= 0.45;
  if (isKnownTrack) {
    affinityScore += FAMILIAR_TRACK_BONUS[mode];
  }

  // Co-occurrence applies only to candidates already rooted in the current track's radio or related set.
  let coocSum = 0;
  if (origin.sources.has('primary_radio') || origin.sources.has('related')) {
    for (const fromArtist of [...seedArtists, ...anchorArtists]) {
      const neighbors = profile.cooccurrence[fromArtist];
      if (!neighbors) continue;
      for (const toArtist of artists) {
        coocSum += neighbors[toArtist] ?? 0;
      }
    }
    affinityScore += Math.min(5, Math.log1p(coocSum) * 2.5);
  }

  // 3. Behavioral feedback (completions, likes, early skips, session skips)
  let behaviorScore = 0;
  const fb = profile.feedbackByTrack[track.videoId];
  if (fb) {
    behaviorScore += Math.min(16, fb.likes * 6 + Math.min(3, fb.completions) * 2.5);
    behaviorScore -= Math.min(35, fb.earlySkips * 14);
  }
  if (sessionSkippedArtists && artists.some((a) => sessionSkippedArtists.has(a))) {
    behaviorScore -= 24;
  }

  // 4. Time-of-day habit bonus (0..8)
  const hourAffinity = Math.max(0, bestArtistValue(artists, profile.hourArtists, 0));
  const timeBonus = hourAffinity * 7;

  // 5. Opportunistic sonic continuity from cached AutoMix analysis (-3..+8)
  let sonicBonus = 0;
  if (automixMeta) {
    const seedMeta = automixMeta.get(seed.videoId);
    const candMeta = automixMeta.get(track.videoId);
    if (seedMeta && candMeta) {
      sonicBonus += tempoCompatibilityBonus(seedMeta.bpm, candMeta.bpm);
      const energyDelta = Math.abs(seedMeta.energyMean - candMeta.energyMean);
      if (energyDelta <= 0.18) sonicBonus += 3;
      else if (energyDelta >= 0.5) sonicBonus -= 2;
    }
  }

  // 6. Freshness / anti-repetition penalty
  let freshnessPenalty = 0;
  const lastPlayed = profile.recentPlayedAt.get(track.videoId) ?? 0;
  if (lastPlayed > 0) {
    const ageMs = Math.max(0, nowMs - lastPlayed);
    if (ageMs < 6 * HOUR_MS) freshnessPenalty = -38;
    else if (ageMs < 24 * HOUR_MS) freshnessPenalty = -24;
    else if (ageMs < 72 * HOUR_MS) freshnessPenalty = -10;
  }

  const total = contextScore + affinityScore + behaviorScore + timeBonus + sonicBonus + freshnessPenalty;

  let reason = 'Similar vibe';
  if (isFamiliar && affinityNorm >= 0.3) reason = 'Familiar favorite';
  else if (coocSum > 0 || origin.sources.has('session_anchor')) reason = 'Matches your session';
  else if (affinityNorm >= 0.2 || artists.some((a) => pool.similarArtists.has(a))) reason = 'Matches artists you like';

  return {
    origin,
    artists,
    score: total,
    isFamiliar,
    reason,
  };
}

function sampleFromTop<T extends { effectiveScore: number }>(candidates: readonly T[], random: () => number): T {
  const top = candidates[0]!;
  if (candidates.length === 1) return top;
  const near = candidates.filter((c) => top.effectiveScore - c.effectiveScore <= 5.5).slice(0, 3);
  if (near.length <= 1) return top;

  const temp = 2.4;
  const weights = near.map((c) => Math.exp((c.effectiveScore - top.effectiveScore) / temp));
  const sum = weights.reduce((acc, w) => acc + w, 0);
  let target = random() * sum;
  for (let i = 0; i < near.length; i++) {
    target -= weights[i]!;
    if (target <= 0) return near[i]!;
  }
  return near[near.length - 1]!;
}

/**
 * Ranks and selects a diverse AutoPlay sequence respecting per-artist caps,
 * minimum artist spacing, and familiar/discovery exploration ratio.
 */
export function selectSmartQueue(opts: RankOptions): RankedCandidate[] {
  const {
    seed,
    existing,
    pool,
    profile,
    mode,
    limit,
    random = Math.random,
  } = opts;

  if (limit <= 0 || pool.items.length === 0) return [];

  const takenTracks = [...existing];
  const seedArtists = new Set(extractArtistKeys(artistLine(seed)));

  const matchingFormat = pool.items.filter((item) => item.isVideo === pool.seedIsVideo);
  const preferredPool = matchingFormat.length > 0 ? matchingFormat : pool.items;

  const eligible = preferredPool.filter((item) => {
    if (profile.blockedTrackIds.has(item.track.videoId)) return false;
    if (takenTracks.some((t) => isSameRecording(t, item.track))) return false;
    // Strict On-Vibe Gate: candidates must belong to the active track's radio, related list, or vibe artists.
    const itemArtists = extractArtistKeys(artistLine(item.track));
    return (
      item.sources.has('primary_radio') ||
      item.sources.has('related') ||
      itemArtists.some((a) => pool.vibeArtists.has(a))
    );
  });

  if (eligible.length === 0) return [];

  const scored = eligible
    .map((origin) => scoreCandidate(origin, opts))
    .sort((a, b) => b.score - a.score);

  const selected: RankedCandidate[] = [];
  const usedIds = new Set<string>();
  const artistCounts = new Map<string, number>();
  const recentArtistSlots: string[][] = [];
  let familiarCount = 0;

  const targetRatio = TARGET_FAMILIAR_RATIO[mode];

  for (const minSpacing of [ARTIST_SPACING_WINDOW, 1, 0]) {
    while (selected.length < limit) {
      const currentRatio = selected.length > 0 ? familiarCount / selected.length : 0;
      const wantFamiliar = currentRatio < targetRatio;
      const recentBlocked = new Set<string>(
        minSpacing > 0 ? recentArtistSlots.slice(-minSpacing).flat() : [],
      );

      const roundCandidates: { item: ScoredItem; effectiveScore: number }[] = [];

      for (const item of scored) {
        if (usedIds.has(item.origin.track.videoId)) continue;
        if (takenTracks.some((t) => isSameRecording(t, item.origin.track))) continue;

        const lead = item.artists.slice().sort()[0];
        if (lead !== undefined) {
          const cap = item.artists.some((a) => seedArtists.has(a)) ? SEED_ARTIST_LIMIT : PER_ARTIST_LIMIT;
          if ((artistCounts.get(lead) ?? 0) >= cap) continue;
          if (minSpacing > 0 && item.artists.some((a) => recentBlocked.has(a))) continue;
        }

        const pacingBonus = item.isFamiliar === wantFamiliar ? 3 : 0;
        roundCandidates.push({ item, effectiveScore: item.score + pacingBonus });
      }

      if (roundCandidates.length === 0) break;
      roundCandidates.sort((a, b) => b.effectiveScore - a.effectiveScore);

      const chosen = sampleFromTop(roundCandidates, random).item;
      const track = chosen.origin.track;

      usedIds.add(track.videoId);
      takenTracks.push(track);

      const lead = chosen.artists.slice().sort()[0];
      if (lead !== undefined) {
        artistCounts.set(lead, (artistCounts.get(lead) ?? 0) + 1);
      }
      recentArtistSlots.push(chosen.artists);

      if (chosen.isFamiliar) familiarCount += 1;
      selected.push({
        track,
        score: chosen.score,
        isFamiliar: chosen.isFamiliar,
        reason: chosen.reason,
      });
    }
    if (selected.length >= limit) break;
  }

  return selected;
}
