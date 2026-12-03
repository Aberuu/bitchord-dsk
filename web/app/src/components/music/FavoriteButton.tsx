import { StarFilledIcon, StarIcon } from '@/components/icons/Transport';
import { useLikeStatus, useSetLiked, useSignedIn } from '@/data/music/queries';
import { usePlayer } from '@/state/player';

interface FavoriteButtonProps {
  videoId: string | null;
  className?: string;
  size?: number;
}

/**
 * Apple's Favorite star, backed by YouTube Music's like (a liked song joins
 * Liked Music). Only shown signed in; the state is read from the track's
 * watch page, as YouTube's own player reads it.
 */
export function FavoriteButton({ videoId, className, size = 18 }: FavoriteButtonProps) {
  const signedIn = useSignedIn();
  const status = useLikeStatus(videoId);
  const setLiked = useSetLiked();
  if (!signedIn || !videoId) return null;
  const liked = status.data === 'LIKE';
  return (
    <button
      className={className}
      aria-label={liked ? 'Unfavorite' : 'Favorite'}
      aria-pressed={liked}
      disabled={status.isPending}
      onClick={(event) => {
        event.stopPropagation();
        const { queue, index, nowPlaying } = usePlayer.getState();
        const queued = queue[index]?.track.videoId === videoId ? queue[index]!.track : queue.find((e) => e.track.videoId === videoId)?.track;
        const trackMeta = queued
          ? { title: queued.title, artists: queued.artists }
          : nowPlaying?.videoId === videoId
            ? { title: nowPlaying.title, artists: nowPlaying.artist ? [{ name: nowPlaying.artist, id: null }] : [] }
            : undefined;
        setLiked.mutate({ videoId, liked: !liked, track: trackMeta });
      }}
    >
      {liked ? <StarFilledIcon size={size} /> : <StarIcon size={size} />}
    </button>
  );
}
