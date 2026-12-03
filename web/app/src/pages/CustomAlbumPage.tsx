import { Check, Disc3, MoreHorizontal, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useContextMenu } from '@/components/contextMenu';
import { Menu, MenuItem, MenuSeparator } from '@/components/Menu';
import { Artwork } from '@/components/music/Artwork';
import { DetailHeader, detailButton } from '@/components/music/DetailHeader';
import { ExplicitBadge } from '@/components/music/ExplicitBadge';
import { formatDuration } from '@/components/music/links';
import { playList, shuffleList } from '@/components/music/play';
import { PauseIcon, PlayIcon } from '@/components/icons/Transport';
import { searchSongs } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import { desktopApi, isTauriDesktop } from '@/desktop/tauriBridge';
import { getBridge } from '@/extension/bridge';
import { useArtworkColor } from '@/lib/artworkColor';
import { usePageTint } from '@/lib/usePageTint';
import { artistLine } from '@/playback/queue/builder';
import { AlbumSkeleton } from '@/skeletons/PageSkeletons';
import { albumCoverOf, useCustomAlbums } from '@/state/customAlbums';
import { usePlayer } from '@/state/player';
import { detailFooter } from './pageStyles';

function totalDurationLabel(tracks: readonly Track[]): string {
  const totalSec = tracks.reduce((sum, t) => sum + Math.max(0, t.durationSec ?? 0), 0);
  if (totalSec <= 0) return '';
  const mins = Math.round(totalSec / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
}

function AlbumTrackRow({
  track,
  index,
  total,
  albumTitle,
  albumId,
  cover,
  onPlay,
  onMove,
  onRemove,
}: {
  track: Track;
  index: number;
  total: number;
  albumTitle: string;
  albumId: string;
  cover: string | null;
  onPlay: () => void;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
}) {
  const menu = useContextMenu();
  const playing = usePlayer((s) => s.nowPlaying?.videoId === track.videoId);
  const status = usePlayer((s) => s.status);
  const { togglePlay, playNext, addToQueue } = usePlayer.getState();
  const paused = status === 'paused' || status === 'idle';
  const showPause = playing && !paused;
  const source = { title: albumTitle, type: 'album' as const, id: albumId };

  return (
    <div
      className="group/row relative grid h-[50px] grid-cols-[minmax(0,1fr)_auto] items-center rounded-row bg-transparent transition-colors duration-150 ease-out hover:bg-tracklist-hover data-open:bg-tracklist-hover data-current:bg-[color-mix(in_srgb,var(--systemPrimary)_12%,transparent)] before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:border-t-[0.5px] before:border-t-divider hover:before:border-t-transparent data-open:before:border-t-transparent data-current:before:border-t-transparent"
      data-current={playing || undefined}
      data-open={menu.isOpen || undefined}
      onContextMenu={menu.openAtEvent}
      onDoubleClick={onPlay}
    >
      <div className="flex h-full min-w-0 items-center pe-2.5">
        <button
          type="button"
          className="relative grid size-[46px] flex-none cursor-pointer place-items-center"
          onClick={playing ? togglePlay : onPlay}
          aria-label={showPause ? `Pause ${track.title}` : `Play ${track.title}`}
        >
          <span
            className="type-body tabular-nums text-secondary group-hover/row:hidden data-playing:hidden"
            data-playing={playing || undefined}
          >
            {index + 1}
          </span>
          <span
            className="hidden text-primary group-hover/row:grid group-hover/row:place-items-center data-playing:grid data-playing:place-items-center data-playing:text-key"
            data-playing={playing || undefined}
          >
            {showPause ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
          </span>
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          <button
            type="button"
            onClick={onPlay}
            className="flex min-w-0 cursor-pointer items-center gap-1.5 text-start type-body text-primary"
          >
            <span className="truncate">{track.title}</span>
            {track.explicit && <ExplicitBadge />}
          </button>
          {artistLine(track) && (
            <span className="truncate type-caption-1 text-secondary">{artistLine(track)}</span>
          )}
        </div>
      </div>

      <div className="relative flex items-center justify-end gap-1 pe-3">
        <span className="type-body tabular-nums text-secondary group-hover/row:invisible group-has-[[data-open]]/row:invisible">
          {formatDuration(track.durationSec)}
        </span>
        <button
          type="button"
          aria-label={`More options for ${track.title}`}
          aria-haspopup="menu"
          data-open={menu.isOpen || undefined}
          onClick={(e) => {
            e.stopPropagation();
            menu.toggleFromAnchor(e.currentTarget);
          }}
          className="absolute right-3 hidden size-7 place-items-center rounded-full text-key group-hover/row:grid hover:bg-quinary data-open:grid"
        >
          <MoreHorizontal size={16} strokeWidth={2} />
        </button>
      </div>

      {menu.isOpen && (
        <Menu
          anchor={menu.anchor}
          point={menu.point}
          returnFocusTo={menu.returnFocusTo}
          onClose={menu.close}
          label={track.title}
        >
          <MenuItem onSelect={() => (menu.close(), onPlay())}>Play Now</MenuItem>
          <MenuItem
            onSelect={() => {
              menu.close();
              playNext([cover && !track.thumbnail ? { ...track, thumbnail: cover } : track], source);
            }}
          >
            Play Next
          </MenuItem>
          <MenuItem
            onSelect={() => {
              menu.close();
              addToQueue([cover && !track.thumbnail ? { ...track, thumbnail: cover } : track], source);
            }}
          >
            Add to Queue
          </MenuItem>
          {(index > 0 || index < total - 1) && <MenuSeparator />}
          {index > 0 && <MenuItem onSelect={() => (menu.close(), onMove(-1))}>Move Up</MenuItem>}
          {index < total - 1 && <MenuItem onSelect={() => (menu.close(), onMove(1))}>Move Down</MenuItem>}
          <MenuSeparator />
          <MenuItem destructive onSelect={() => (menu.close(), onRemove())}>
            Remove from Album
          </MenuItem>
        </Menu>
      )}
    </div>
  );
}

interface PickerTrack {
  track: Track;
  badge: string;
}

function AddSongsPanel({
  albumId,
  existingIds,
  onClose,
}: {
  albumId: string;
  existingIds: ReadonlySet<string>;
  onClose: () => void;
}) {
  const addTrackToAlbum = useCustomAlbums((s) => s.addTrackToAlbum);
  const [query, setQuery] = useState('');
  const [offlineItems, setOfflineItems] = useState<PickerTrack[]>([]);
  const [ytResults, setYtResults] = useState<Track[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let alive = true;
    void Promise.all([
      desktopApi.downloadsList().catch(() => []),
      desktopApi.localListTracks().catch(() => []),
    ]).then(([downloads, locals]) => {
      if (!alive) return;
      const merged: PickerTrack[] = [
        ...downloads.map((d) => ({
          badge: 'Offline',
          track: {
            videoId: d.videoId,
            title: d.title,
            artists: d.artist ? d.artist.split(', ').map((name) => ({ name, id: null })) : [],
            album: d.album ? { name: d.album, id: null } : null,
            durationSec: d.durationSec,
            explicit: false,
            thumbnail: d.artworkUrl,
            index: null,
            plays: null,
          } satisfies Track,
        })),
        ...locals.map((l) => ({
          badge: 'Local',
          track: {
            videoId: l.id,
            title: l.title,
            artists: [{ name: l.artist, id: null }],
            album: l.album ? { name: l.album, id: null } : null,
            durationSec: l.durationSec,
            explicit: false,
            thumbnail: null,
            index: null,
            plays: null,
          } satisfies Track,
        })),
      ];
      setOfflineItems(merged);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2 || (!isTauriDesktop() && !getBridge())) {
      setYtResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void searchSongs(trimmed)
        .then((tracks) => {
          if (!cancelled) setYtResults(tracks.slice(0, 12));
        })
        .catch(() => {
          if (!cancelled) setYtResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query]);

  const filteredOffline = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return offlineItems.slice(0, 16);
    return offlineItems
      .filter(
        ({ track }) =>
          track.title.toLowerCase().includes(needle) || artistLine(track).toLowerCase().includes(needle),
      )
      .slice(0, 16);
  }, [offlineItems, query]);

  const combined = useMemo(() => {
    const seen = new Set<string>();
    const list: PickerTrack[] = [];
    for (const item of filteredOffline) {
      if (seen.has(item.track.videoId)) continue;
      seen.add(item.track.videoId);
      list.push(item);
    }
    for (const track of ytResults) {
      if (seen.has(track.videoId)) continue;
      seen.add(track.videoId);
      list.push({ track, badge: 'YouTube' });
    }
    return list;
  }, [filteredOffline, ytResults]);

  return (
    <section
      aria-label="Add songs to album"
      className="mx-(--body-gutter) mb-6 overflow-hidden rounded-[16px] border border-(--labelDivider) bg-quinary"
    >
      <div className="flex items-center gap-2 border-b border-divider px-4 py-3">
        <Search size={16} className="flex-none text-secondary" aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          placeholder="Search YouTube Music, Downloads, or Local Music..."
          aria-label="Search songs to add to album"
          autoFocus
          className="min-w-0 flex-1 bg-transparent type-body text-primary placeholder:text-tertiary focus:outline-none"
        />
        <button
          type="button"
          onClick={onClose}
          aria-label="Close song picker"
          className="grid size-7 place-items-center rounded-full text-secondary hover:bg-quaternary hover:text-primary"
        >
          <X size={15} />
        </button>
      </div>

      <div className="max-h-[300px] overflow-y-auto divide-y divide-divider">
        {searching && (
          <p className="px-4 py-3 type-callout text-secondary">Searching songs...</p>
        )}
        {!searching && combined.length === 0 && (
          <p className="px-4 py-4 type-callout text-secondary">
            {query.trim().length < 2
              ? 'Type a song or artist name to search, or use "..." / right-click on any song and pick Add to Album.'
              : 'No matching tracks found.'}
          </p>
        )}
        {combined.map(({ track, badge }) => {
          const added = existingIds.has(track.videoId);
          return (
            <div key={track.videoId} className="flex items-center gap-3 px-4 py-2.5">
              <div className="size-10 flex-none overflow-hidden rounded-[6px] bg-quaternary">
                {track.thumbnail ? (
                  <Artwork src={track.thumbnail} displayWidth={40} radius="6px" />
                ) : (
                  <div className="grid size-full place-items-center text-tertiary">
                    <Disc3 size={18} />
                  </div>
                )}
              </div>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate type-body-emphasized text-primary">{track.title}</span>
                <span className="truncate type-caption-1 text-secondary">
                  {[artistLine(track) || 'Unknown Artist', badge].join(' · ')}
                </span>
              </div>
              <button
                type="button"
                disabled={added}
                onClick={() => void addTrackToAlbum(albumId, track)}
                className="inline-flex h-8 items-center gap-1 rounded-pill bg-quaternary px-3 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-55"
              >
                {added ? (
                  <>
                    <Check size={13} /> Added
                  </>
                ) : (
                  <>
                    <Plus size={13} /> Add
                  </>
                )}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export default function CustomAlbumPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  const navigate = useNavigate();

  const albums = useCustomAlbums((s) => s.albums);
  const loaded = useCustomAlbums((s) => s.loaded);
  const hydrate = useCustomAlbums((s) => s.hydrate);
  const openEditAlbum = useCustomAlbums((s) => s.openEditAlbum);
  const deleteAlbum = useCustomAlbums((s) => s.deleteAlbum);
  const removeTrackFromAlbum = useCustomAlbums((s) => s.removeTrackFromAlbum);
  const moveTrackInAlbum = useCustomAlbums((s) => s.moveTrackInAlbum);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    void hydrate().catch(() => {});
  }, [hydrate]);

  useEffect(() => {
    setPickerOpen(false);
    setConfirmDelete(false);
  }, [id]);

  const album = albums.find((a) => a.id === id);
  const cover = album ? albumCoverOf(album) : null;
  const tint = useArtworkColor(cover);
  usePageTint(tint);

  if (!loaded && !album) return <AlbumSkeleton />;

  if (!album) {
    return (
      <div className="mx-(--body-gutter) mt-12 max-w-[480px] rounded-[16px] bg-quinary p-6">
        <h1 className="type-title-2-emphasized text-primary">Album not found</h1>
        <p className="mt-1.5 type-body text-secondary">This custom album may have been removed.</p>
        <button
          type="button"
          onClick={() => void navigate('/library')}
          className="mt-4 rounded-pill bg-pill-bg px-4 py-2 type-callout-emphasized text-pill hover:opacity-90"
        >
          Back to Library
        </button>
      </div>
    );
  }

  const songCountLabel = album.tracks.length === 1 ? '1 song' : `${album.tracks.length} songs`;
  const durationLabel = totalDurationLabel(album.tracks);
  const meta = [songCountLabel, durationLabel].filter(Boolean).join(' · ');
  const context = {
    source: { title: album.title, type: 'album' as const, id: album.id },
    fallbackArtwork: cover,
    fallbackArtists: album.artist ? [{ name: album.artist, id: null }] : [],
  };
  const existingIds = new Set(album.tracks.map((t) => t.videoId));

  return (
    <>
      <DetailHeader
        info={{
          title: album.title,
          subtitle: album.year ? `Custom Album · ${album.year}` : 'Custom Album',
          meta,
          description: album.description || null,
          thumbnail: cover,
          artists: album.artist ? [{ name: album.artist, id: null }] : [],
          explicit: false,
          library: null,
        }}
        canPlay={album.tracks.length > 0}
        onPlay={() => playList(album.tracks, 0, context)}
        onShuffle={() => shuffleList(album.tracks, context)}
        extra={
          <>
            <button
              type="button"
              className={detailButton.circle}
              aria-label="Add songs"
              title="Add songs"
              onClick={() => setPickerOpen((v) => !v)}
            >
              <Plus size={18} strokeWidth={2.2} />
            </button>
            <button
              type="button"
              className={detailButton.circle}
              aria-label="Edit album"
              title="Edit album"
              onClick={() => openEditAlbum(album.id)}
            >
              <Pencil size={16} strokeWidth={2} />
            </button>
            <button
              type="button"
              className={detailButton.circle}
              aria-label="Delete album"
              title="Delete album"
              onClick={() => setConfirmDelete((v) => !v)}
            >
              <Trash2 size={16} strokeWidth={2} />
            </button>
          </>
        }
      />

      {confirmDelete && (
        <div className="mx-(--body-gutter) mb-6 flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-(--labelDivider) bg-quinary px-4 py-3">
          <p className="type-body text-primary">
            Delete <span className="type-body-emphasized">{album.title}</span> from My Albums? Your saved tracks stay in your library.
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="rounded-pill bg-quaternary px-3.5 py-1.5 type-callout-emphasized text-primary hover:bg-tracklist-hover"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                void deleteAlbum(album.id).then(() => navigate('/library'));
              }}
              className="rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white hover:opacity-90"
            >
              Confirm Delete
            </button>
          </div>
        </div>
      )}

      {pickerOpen && (
        <AddSongsPanel albumId={album.id} existingIds={existingIds} onClose={() => setPickerOpen(false)} />
      )}

      {album.tracks.length === 0 ? (
        <div className="mx-(--body-gutter) mb-8 flex flex-col items-start gap-3 rounded-[16px] bg-quinary px-5 py-6">
          <p className="type-title-3-emphasized text-primary">This album has no songs yet</p>
          <p className="type-body text-secondary">
            Add songs using the button below, or right-click any track anywhere in BitChord and pick Add to Album.
          </p>
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-pill bg-pill-bg px-4 py-2 type-callout-emphasized text-pill hover:opacity-90"
          >
            <Plus size={15} /> Add Songs
          </button>
        </div>
      ) : (
        <div className="mx-(--body-gutter)">
          {album.tracks.map((track, idx) => (
            <AlbumTrackRow
              key={track.videoId}
              track={track}
              index={idx}
              total={album.tracks.length}
              albumTitle={album.title}
              albumId={album.id}
              cover={cover}
              onPlay={() => playList(album.tracks, idx, context)}
              onMove={(dir) => void moveTrackInAlbum(album.id, idx, dir)}
              onRemove={() => void removeTrackFromAlbum(album.id, track.videoId)}
            />
          ))}
        </div>
      )}

      <footer className={detailFooter}>
        <p>{album.year ? `Custom Album · ${album.year}` : 'Custom Album'}</p>
        <p>{meta}</p>
        {album.artist && <p>{album.artist}</p>}
      </footer>
    </>
  );
}
