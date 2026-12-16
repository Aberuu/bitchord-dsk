import { create } from 'zustand';
import type { Track } from '@/data/music/types';
import {
  deleteCustomAlbumRecord,
  loadAllCustomAlbums,
  putCustomAlbum,
  recordCustomAlbumDeleted,
  replaceAllCustomAlbums,
  saveDeletedCustomAlbumTombstones,
  type CustomAlbum,
} from '@/data/customAlbumsDb';

export type { CustomAlbum };

export type AlbumEditorState =
  | { mode: 'create'; initialTrack?: Track; navigateOnCreate?: boolean }
  | { mode: 'edit'; albumId: string }
  | null;

export interface CreateAlbumInput {
  title: string;
  artist?: string;
  year?: string;
  description?: string;
  coverDataUrl?: string | null;
  tracks?: Track[];
}

export type UpdateAlbumPatch = Partial<
  Pick<CustomAlbum, 'title' | 'artist' | 'year' | 'description' | 'coverDataUrl'>
>;

interface CustomAlbumsStore {
  albums: CustomAlbum[];
  loaded: boolean;
  editorModal: AlbumEditorState;
  hydrate: () => Promise<void>;
  openCreateAlbum: (opts?: { initialTrack?: Track; navigateOnCreate?: boolean }) => void;
  openEditAlbum: (albumId: string) => void;
  closeEditor: () => void;
  createAlbum: (input: CreateAlbumInput) => Promise<CustomAlbum>;
  updateAlbum: (id: string, patch: UpdateAlbumPatch) => Promise<void>;
  deleteAlbum: (id: string) => Promise<void>;
  addTrackToAlbum: (albumId: string, track: Track) => Promise<boolean>;
  removeTrackFromAlbum: (albumId: string, videoId: string) => Promise<void>;
  moveTrackInAlbum: (albumId: string, fromIndex: number, direction: -1 | 1) => Promise<void>;
  replaceAlbumsFromSync: (albums: CustomAlbum[], tombstones: Record<string, number>) => Promise<void>;
}

let hydrating: Promise<void> | null = null;

function makeAlbumId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `alb_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `alb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** Resolves the artwork to display for a custom album: explicit cover first, else first track thumbnail. */
export function albumCoverOf(album: CustomAlbum): string | null {
  if (album.coverDataUrl) return album.coverDataUrl;
  return album.tracks.find((t) => t.thumbnail)?.thumbnail ?? null;
}

export const useCustomAlbums = create<CustomAlbumsStore>()((set, get) => ({
  albums: [],
  loaded: false,
  editorModal: null,

  hydrate() {
    if (get().loaded) return Promise.resolve();
    if (typeof indexedDB === 'undefined') {
      try {
        if (typeof localStorage !== 'undefined' && !localStorage.getItem('bitchord:custom-albums:v1')) {
          set({ albums: [], loaded: true });
          hydrating = null;
          return Promise.resolve();
        }
      } catch {
        // Fall through to async load.
      }
    }
    const pending =
      hydrating ??
      (hydrating = loadAllCustomAlbums()
        .then((albums) => {
          set({ albums, loaded: true });
        })
        .finally(() => {
          hydrating = null;
        }));
    return pending;
  },

  openCreateAlbum(opts) {
    set({
      editorModal: {
        mode: 'create',
        initialTrack: opts?.initialTrack,
        navigateOnCreate: opts?.navigateOnCreate ?? !opts?.initialTrack,
      },
    });
  },

  openEditAlbum(albumId) {
    set({ editorModal: { mode: 'edit', albumId } });
  },

  closeEditor() {
    set({ editorModal: null });
  },

  async createAlbum(input) {
    const now = Date.now();
    const trimmedTitle = input.title.trim() || 'Untitled Album';
    const album: CustomAlbum = {
      id: makeAlbumId(),
      title: trimmedTitle,
      artist: (input.artist ?? '').trim(),
      year: (input.year ?? '').trim() || String(new Date(now).getFullYear()),
      description: (input.description ?? '').trim(),
      coverDataUrl: input.coverDataUrl ?? null,
      tracks: (input.tracks ?? []).slice(),
      createdAtMs: now,
      updatedAtMs: now,
    };
    set((s) => ({ albums: [album, ...s.albums], loaded: true }));
    await putCustomAlbum(album);
    return album;
  },

  async updateAlbum(id, patch) {
    const current = get().albums.find((a) => a.id === id);
    if (!current) return;
    const updated: CustomAlbum = {
      ...current,
      ...(patch.title !== undefined && { title: patch.title.trim() || current.title }),
      ...(patch.artist !== undefined && { artist: patch.artist.trim() }),
      ...(patch.year !== undefined && { year: patch.year.trim() }),
      ...(patch.description !== undefined && { description: patch.description.trim() }),
      ...(patch.coverDataUrl !== undefined && { coverDataUrl: patch.coverDataUrl }),
      updatedAtMs: Date.now(),
    };
    set((s) => ({
      albums: s.albums.map((a) => (a.id === id ? updated : a)).sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    }));
    await putCustomAlbum(updated);
  },

  async deleteAlbum(id) {
    set((s) => ({ albums: s.albums.filter((a) => a.id !== id) }));
    recordCustomAlbumDeleted(id, Date.now());
    await deleteCustomAlbumRecord(id);
  },

  async addTrackToAlbum(albumId, track) {
    const current = get().albums.find((a) => a.id === albumId);
    if (!current) return false;
    if (current.tracks.some((t) => t.videoId === track.videoId)) return false;
    const updated: CustomAlbum = {
      ...current,
      tracks: [...current.tracks, track],
      updatedAtMs: Date.now(),
    };
    set((s) => ({
      albums: s.albums.map((a) => (a.id === albumId ? updated : a)),
    }));
    await putCustomAlbum(updated);
    return true;
  },

  async removeTrackFromAlbum(albumId, videoId) {
    const current = get().albums.find((a) => a.id === albumId);
    if (!current) return;
    const nextTracks = current.tracks.filter((t) => t.videoId !== videoId);
    if (nextTracks.length === current.tracks.length) return;
    const updated: CustomAlbum = {
      ...current,
      tracks: nextTracks,
      updatedAtMs: Date.now(),
    };
    set((s) => ({
      albums: s.albums.map((a) => (a.id === albumId ? updated : a)),
    }));
    await putCustomAlbum(updated);
  },

  async moveTrackInAlbum(albumId, fromIndex, direction) {
    const current = get().albums.find((a) => a.id === albumId);
    if (!current) return;
    const toIndex = fromIndex + direction;
    if (fromIndex < 0 || fromIndex >= current.tracks.length || toIndex < 0 || toIndex >= current.tracks.length) {
      return;
    }
    const nextTracks = [...current.tracks];
    const [moved] = nextTracks.splice(fromIndex, 1);
    if (!moved) return;
    nextTracks.splice(toIndex, 0, moved);
    const updated: CustomAlbum = {
      ...current,
      tracks: nextTracks,
      updatedAtMs: Date.now(),
    };
    set((s) => ({
      albums: s.albums.map((a) => (a.id === albumId ? updated : a)),
    }));
    await putCustomAlbum(updated);
  },

  async replaceAlbumsFromSync(albums, tombstones) {
    const sorted = [...albums].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    saveDeletedCustomAlbumTombstones(tombstones);
    set({ albums: sorted, loaded: true });
    await replaceAllCustomAlbums(sorted);
  },
}));
