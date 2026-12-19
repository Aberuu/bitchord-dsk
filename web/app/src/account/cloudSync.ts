import { useEffect } from 'react';
import {
  loadDeletedCustomAlbumTombstones,
  type CustomAlbum,
} from '@/data/customAlbumsDb';
import { statsApi } from '@/desktop/statsApi';
import { desktopApi, isTauriDesktop } from '@/desktop/tauriBridge';
import {
  subscribeTasteChanges,
  tasteStore,
  type TasteState,
  type TrackFeedback,
  type ArtistAffinity,
} from '@/playback/recommend/tasteStore';
import { useCustomAlbums } from '@/state/customAlbums';
import {
  applyPortablePlayerSettings,
  exportPortablePlayerSettings,
  usePlayer,
  type PortablePlayerSettings,
} from '@/state/player';
import {
  applyPortableUiSettings,
  exportPortableUiSettings,
  useUi,
  type PortableUiSettings,
} from '@/state/ui';
import { useBitChordAccount } from './accountStore';
import { createBitChordSupabaseClient } from './supabaseClient';
import { useYtLinkStore } from './ytLinkSync';

export interface RemoteCustomAlbumRow {
  user_id?: string;
  id: string;
  title: string;
  artist: string;
  year: string;
  description: string;
  cover_data_url: string | null;
  tracks_json: unknown;
  created_at_ms: number;
  updated_at_ms: number;
  deleted_at_ms: number | null;
}

export interface PortableCloudSettingsBundle {
  ui: PortableUiSettings;
  player: PortablePlayerSettings;
}

interface CloudSyncMeta {
  settingsUpdatedAtMs: number;
  tasteUpdatedAtMs: number;
}

const SYNC_META_KEY_PREFIX = 'bitchord:cloud-sync-meta:v1:';
const WEB_DEVICE_ID_KEY = 'bitchord:web-device-id:v1';
const DEBOUNCE_SYNC_MS = 4_000;
const PERIODIC_SYNC_MS = 5 * 60_000;

let applyingRemoteSync = false;
let inflightSync: Promise<void> | null = null;

function readSyncMeta(userId: string): CloudSyncMeta {
  try {
    if (typeof localStorage === 'undefined') {
      return { settingsUpdatedAtMs: 0, tasteUpdatedAtMs: 0 };
    }
    const raw = localStorage.getItem(`${SYNC_META_KEY_PREFIX}${userId}`);
    if (!raw) return { settingsUpdatedAtMs: 0, tasteUpdatedAtMs: 0 };
    const parsed = JSON.parse(raw) as Partial<CloudSyncMeta>;
    return {
      settingsUpdatedAtMs:
        typeof parsed.settingsUpdatedAtMs === 'number' && Number.isFinite(parsed.settingsUpdatedAtMs)
          ? parsed.settingsUpdatedAtMs
          : 0,
      tasteUpdatedAtMs:
        typeof parsed.tasteUpdatedAtMs === 'number' && Number.isFinite(parsed.tasteUpdatedAtMs)
          ? parsed.tasteUpdatedAtMs
          : 0,
    };
  } catch {
    return { settingsUpdatedAtMs: 0, tasteUpdatedAtMs: 0 };
  }
}

function writeSyncMeta(userId: string, meta: CloudSyncMeta): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${SYNC_META_KEY_PREFIX}${userId}`, JSON.stringify(meta));
    }
  } catch {
    // Ignore storage quota errors in restricted webviews.
  }
}

function markLocalSettingsDirty(userId: string): void {
  const prev = readSyncMeta(userId);
  writeSyncMeta(userId, { ...prev, settingsUpdatedAtMs: Date.now() });
}

function markLocalTasteDirty(userId: string): void {
  const prev = readSyncMeta(userId);
  writeSyncMeta(userId, { ...prev, tasteUpdatedAtMs: Date.now() });
}

async function resolveDeviceIdentity(): Promise<{ deviceId: string; deviceName: string }> {
  if (isTauriDesktop()) {
    return desktopApi.getDeviceIdentity();
  }
  try {
    if (typeof localStorage !== 'undefined') {
      let existing = localStorage.getItem(WEB_DEVICE_ID_KEY);
      if (!existing) {
        existing =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? `web_${crypto.randomUUID()}`
            : `web_${Date.now().toString(36)}`;
        localStorage.setItem(WEB_DEVICE_ID_KEY, existing);
      }
      return { deviceId: existing, deviceName: 'BitChord Web' };
    }
  } catch {
    // Fall back to ephemeral web device id.
  }
  return { deviceId: 'web-default', deviceName: 'BitChord Web' };
}

/**
 * Merges local Custom Albums + deletion tombstones against remote `user_custom_albums` rows
 * using last-write-wins ordering on `max(updatedAtMs, deletedAtMs)`.
 */
export function mergeCustomAlbums(
  localAlbums: readonly CustomAlbum[],
  localTombstones: Readonly<Record<string, number>>,
  remoteRows: readonly RemoteCustomAlbumRow[],
): {
  mergedAlbums: CustomAlbum[];
  mergedTombstones: Record<string, number>;
  toUpsertRemote: Omit<RemoteCustomAlbumRow, 'user_id'>[];
  localChanged: boolean;
} {
  const localById = new Map<string, CustomAlbum>(localAlbums.map((a) => [a.id, a]));
  const remoteById = new Map<string, RemoteCustomAlbumRow>(remoteRows.map((r) => [r.id, r]));
  const allIds = new Set<string>([
    ...localById.keys(),
    ...Object.keys(localTombstones),
    ...remoteById.keys(),
  ]);

  const mergedAlbums: CustomAlbum[] = [];
  const mergedTombstones: Record<string, number> = {};
  const toUpsertRemote: Omit<RemoteCustomAlbumRow, 'user_id'>[] = [];
  let localChanged = false;

  for (const id of allIds) {
    const localAlb = localById.get(id) ?? null;
    const localDel = localTombstones[id] ?? 0;
    const localVersion = Math.max(localAlb?.updatedAtMs ?? 0, localDel);
    const localIsDeleted = localDel > 0 && localDel >= (localAlb?.updatedAtMs ?? 0);

    const remoteRow = remoteById.get(id) ?? null;
    const remoteDel = remoteRow?.deleted_at_ms ?? 0;
    const remoteVersion = remoteRow ? Math.max(remoteRow.updated_at_ms, remoteDel) : 0;
    const remoteIsDeleted = Boolean(remoteRow && remoteDel > 0 && remoteDel >= remoteRow.updated_at_ms);

    if (localVersion >= remoteVersion) {
      if (localIsDeleted) {
        mergedTombstones[id] = localDel;
        if (!remoteRow || remoteVersion < localDel || !remoteIsDeleted) {
          toUpsertRemote.push({
            id,
            title: localAlb?.title ?? remoteRow?.title ?? 'Deleted Album',
            artist: localAlb?.artist ?? remoteRow?.artist ?? '',
            year: localAlb?.year ?? remoteRow?.year ?? '',
            description: localAlb?.description ?? remoteRow?.description ?? '',
            cover_data_url: null,
            tracks_json: [],
            created_at_ms: localAlb?.createdAtMs ?? remoteRow?.created_at_ms ?? localDel,
            updated_at_ms: localDel,
            deleted_at_ms: localDel,
          });
        }
      } else if (localAlb) {
        mergedAlbums.push(localAlb);
        if (!remoteRow || remoteVersion < localAlb.updatedAtMs || remoteIsDeleted) {
          toUpsertRemote.push({
            id: localAlb.id,
            title: localAlb.title,
            artist: localAlb.artist,
            year: localAlb.year,
            description: localAlb.description,
            cover_data_url: localAlb.coverDataUrl,
            tracks_json: localAlb.tracks,
            created_at_ms: localAlb.createdAtMs,
            updated_at_ms: localAlb.updatedAtMs,
            deleted_at_ms: null,
          });
        }
      }
      continue;
    }

    // Remote row is strictly newer than local state.
    localChanged = true;
    if (remoteIsDeleted) {
      mergedTombstones[id] = remoteDel;
    } else if (remoteRow) {
      mergedAlbums.push({
        id: remoteRow.id,
        title: remoteRow.title,
        artist: remoteRow.artist ?? '',
        year: remoteRow.year ?? '',
        description: remoteRow.description ?? '',
        coverDataUrl: remoteRow.cover_data_url ?? null,
        tracks: Array.isArray(remoteRow.tracks_json)
          ? (remoteRow.tracks_json as CustomAlbum['tracks'])
          : [],
        createdAtMs: remoteRow.created_at_ms,
        updatedAtMs: remoteRow.updated_at_ms,
      });
    }
  }

  mergedAlbums.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return { mergedAlbums, mergedTombstones, toUpsertRemote, localChanged };
}

/**
 * Additively merges two Smart AutoPlay TasteState snapshots so listening feedback
 * collected across devices combines without resetting history.
 */
export function mergeTasteStates(local: TasteState, remoteRaw: unknown): TasteState {
  if (!remoteRaw || typeof remoteRaw !== 'object') return local;
  const remote = remoteRaw as Partial<TasteState>;

  const tracks: Record<string, TrackFeedback> = { ...local.tracks };
  if (remote.tracks && typeof remote.tracks === 'object') {
    for (const [id, r] of Object.entries(remote.tracks)) {
      if (!r || typeof r !== 'object') continue;
      const l = tracks[id];
      if (!l) {
        tracks[id] = r;
        continue;
      }
      tracks[id] = {
        plays: Math.max(l.plays ?? 0, r.plays ?? 0),
        completions: Math.max(l.completions ?? 0, r.completions ?? 0),
        earlySkips: Math.max(l.earlySkips ?? 0, r.earlySkips ?? 0),
        likes: Math.max(l.likes ?? 0, r.likes ?? 0),
        dislikedUntilMs: Math.max(l.dislikedUntilMs ?? 0, r.dislikedUntilMs ?? 0),
        lastPlayedMs: Math.max(l.lastPlayedMs ?? 0, r.lastPlayedMs ?? 0),
        title: (r.lastPlayedMs ?? 0) > (l.lastPlayedMs ?? 0) ? r.title || l.title : l.title || r.title,
        artists:
          (r.lastPlayedMs ?? 0) > (l.lastPlayedMs ?? 0) && r.artists?.length
            ? r.artists
            : l.artists?.length
              ? l.artists
              : r.artists ?? [],
      };
    }
  }

  const artists: Record<string, ArtistAffinity> = { ...local.artists };
  if (remote.artists && typeof remote.artists === 'object') {
    for (const [key, r] of Object.entries(remote.artists)) {
      if (!r || typeof r !== 'object') continue;
      const l = artists[key];
      if (!l) {
        artists[key] = r;
        continue;
      }
      const remoteNewer = (r.lastInteractedMs ?? 0) > (l.lastInteractedMs ?? 0);
      artists[key] = {
        score: remoteNewer ? r.score : l.score,
        plays: Math.max(l.plays ?? 0, r.plays ?? 0),
        skips: Math.max(l.skips ?? 0, r.skips ?? 0),
        dislikes: Math.max(l.dislikes ?? 0, r.dislikes ?? 0),
        lastInteractedMs: Math.max(l.lastInteractedMs ?? 0, r.lastInteractedMs ?? 0),
        hours: {
          morning: Math.max(l.hours?.morning ?? 0, r.hours?.morning ?? 0),
          afternoon: Math.max(l.hours?.afternoon ?? 0, r.hours?.afternoon ?? 0),
          evening: Math.max(l.hours?.evening ?? 0, r.hours?.evening ?? 0),
          night: Math.max(l.hours?.night ?? 0, r.hours?.night ?? 0),
        },
      };
    }
  }

  const recentMap = new Map<string, { videoId: string; atMs: number }>();
  for (const item of [...(local.recentIds ?? []), ...(Array.isArray(remote.recentIds) ? remote.recentIds : [])]) {
    if (!item || typeof item.videoId !== 'string' || typeof item.atMs !== 'number') continue;
    const prev = recentMap.get(item.videoId);
    if (!prev || item.atMs > prev.atMs) {
      recentMap.set(item.videoId, { videoId: item.videoId, atMs: item.atMs });
    }
  }
  const recentIds = [...recentMap.values()].sort((a, b) => a.atMs - b.atMs).slice(-150);

  const cooccurrence: Record<string, Record<string, number>> = { ...local.cooccurrence };
  if (remote.cooccurrence && typeof remote.cooccurrence === 'object') {
    for (const [from, rMap] of Object.entries(remote.cooccurrence)) {
      if (!rMap || typeof rMap !== 'object') continue;
      const target = { ...(cooccurrence[from] ?? {}) };
      for (const [to, count] of Object.entries(rMap)) {
        if (typeof count === 'number') target[to] = Math.max(target[to] ?? 0, count);
      }
      cooccurrence[from] = target;
    }
  }

  const useRemoteSpotify = (remote.spotifySyncedAtMs ?? 0) > (local.spotifySyncedAtMs ?? 0);
  return {
    version: 1,
    tracks,
    artists,
    recentIds,
    cooccurrence,
    spotifyArtists:
      useRemoteSpotify && remote.spotifyArtists ? remote.spotifyArtists : local.spotifyArtists,
    spotifyTrackKeys:
      useRemoteSpotify && Array.isArray(remote.spotifyTrackKeys)
        ? remote.spotifyTrackKeys
        : local.spotifyTrackKeys,
    spotifySyncedAtMs: Math.max(local.spotifySyncedAtMs ?? 0, remote.spotifySyncedAtMs ?? 0),
  };
}

function hasValidListeningMonths(backupObj: unknown): boolean {
  if (!backupObj || typeof backupObj !== 'object') return false;
  const listening = (backupObj as { listening?: unknown }).listening;
  return (
    Array.isArray(listening) &&
    listening.some(
      (b) =>
        b &&
        typeof b === 'object' &&
        typeof (b as { month?: unknown }).month === 'string' &&
        /^\d{4}-\d{2}$/.test((b as { month: string }).month),
    )
  );
}

/** Runs one bidirectional sync cycle for the currently signed-in BitChord Account. */
export async function syncBitChordCloud(): Promise<void> {
  if (inflightSync) return inflightSync;
  const store = useBitChordAccount.getState();
  const session = store.session;
  if (store.status !== 'signed_in' || !session) return;

  inflightSync = (async () => {
    store.setSyncState({ syncStatus: 'syncing', syncError: null });
    try {
      const token = await store.ensureFreshAccessToken();
      if (!token) {
        throw new Error('Authentication session unavailable.');
      }
      const client = createBitChordSupabaseClient(token);
      const userId = session.userId;

      // 1. Sync My Albums (IndexedDB + tombstone LWW).
      await useCustomAlbums.getState().hydrate();
      const { data: remoteAlbums, error: albumsErr } = await client
        .from('user_custom_albums')
        .select('id, title, artist, year, description, cover_data_url, tracks_json, created_at_ms, updated_at_ms, deleted_at_ms')
        .eq('user_id', userId);
      if (albumsErr) throw new Error(albumsErr.message);

      const mergedAlbumsResult = mergeCustomAlbums(
        useCustomAlbums.getState().albums,
        loadDeletedCustomAlbumTombstones(),
        (remoteAlbums ?? []) as RemoteCustomAlbumRow[],
      );
      if (mergedAlbumsResult.localChanged) {
        applyingRemoteSync = true;
        try {
          await useCustomAlbums
            .getState()
            .replaceAlbumsFromSync(
              mergedAlbumsResult.mergedAlbums,
              mergedAlbumsResult.mergedTombstones,
            );
        } finally {
          applyingRemoteSync = false;
        }
      }
      if (mergedAlbumsResult.toUpsertRemote.length > 0) {
        const { error: upsertErr } = await client
          .from('user_custom_albums')
          .upsert(
            mergedAlbumsResult.toUpsertRemote.map((row) => ({ ...row, user_id: userId })),
            { onConflict: 'user_id,id' },
          );
        if (upsertErr) throw new Error(upsertErr.message);
      }

      // 2. Sync Listening Stats across devices using non-destructive peer backup merging.
      const device = await resolveDeviceIdentity();
      const rawLocalBackup = await statsApi.exportBackupJson();
      const parsedLocalBackup = JSON.parse(rawLocalBackup) as unknown;
      if (hasValidListeningMonths(parsedLocalBackup)) {
        const { error: pushStatsErr } = await client
          .from('user_listening_stats')
          .upsert(
            {
              user_id: userId,
              device_id: device.deviceId,
              device_name: device.deviceName,
              backup_json: parsedLocalBackup,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'user_id,device_id' },
          );
        if (pushStatsErr) throw new Error(pushStatsErr.message);
      }

      const { data: peerStatsRows, error: pullStatsErr } = await client
        .from('user_listening_stats')
        .select('device_id, device_name, backup_json')
        .eq('user_id', userId)
        .neq('device_id', device.deviceId);
      if (pullStatsErr) throw new Error(pullStatsErr.message);

      for (const peer of peerStatsRows ?? []) {
        if (!hasValidListeningMonths(peer.backup_json)) continue;
        await statsApi.mergePeerBackupJson(
          JSON.stringify(peer.backup_json),
          peer.device_id as string,
          (peer.device_name as string) || 'Remote Device',
        );
      }

      // 3. Sync Portable Settings + Smart AutoPlay Taste Profile.
      const { data: cloudRow, error: cloudPullErr } = await client
        .from('user_cloud_state')
        .select('settings_json, taste_json, settings_updated_at, taste_updated_at')
        .eq('user_id', userId)
        .maybeSingle();
      if (cloudPullErr) throw new Error(cloudPullErr.message);

      const meta = readSyncMeta(userId);
      const remoteSettingsMs = cloudRow?.settings_updated_at
        ? Date.parse(cloudRow.settings_updated_at as string) || 0
        : 0;
      const remoteTasteMs = cloudRow?.taste_updated_at
        ? Date.parse(cloudRow.taste_updated_at as string) || 0
        : 0;

      const localBundle: PortableCloudSettingsBundle = {
        ui: exportPortableUiSettings(),
        player: exportPortablePlayerSettings(),
      };
      let nextSettingsBundle = localBundle;
      let nextSettingsIso =
        meta.settingsUpdatedAtMs > 0
          ? new Date(meta.settingsUpdatedAtMs).toISOString()
          : new Date().toISOString();
      let pushSettingsNeeded = !cloudRow || meta.settingsUpdatedAtMs > remoteSettingsMs;

      if (cloudRow && remoteSettingsMs > meta.settingsUpdatedAtMs) {
        const remoteBundle = cloudRow.settings_json as Partial<PortableCloudSettingsBundle> | null;
        if (remoteBundle && typeof remoteBundle === 'object') {
          applyingRemoteSync = true;
          try {
            if (remoteBundle.ui) applyPortableUiSettings(remoteBundle.ui);
            if (remoteBundle.player) applyPortablePlayerSettings(remoteBundle.player);
          } finally {
            applyingRemoteSync = false;
          }
          nextSettingsBundle = {
            ui: exportPortableUiSettings(),
            player: exportPortablePlayerSettings(),
          };
          nextSettingsIso = cloudRow.settings_updated_at as string;
          writeSyncMeta(userId, { ...readSyncMeta(userId), settingsUpdatedAtMs: remoteSettingsMs });
          pushSettingsNeeded = false;
        }
      }

      const localTaste = tasteStore.getState();
      const mergedTaste = cloudRow?.taste_json
        ? mergeTasteStates(localTaste, cloudRow.taste_json)
        : localTaste;
      const tasteSerializedChanged =
        JSON.stringify(mergedTaste) !== JSON.stringify(localTaste);
      if (tasteSerializedChanged) {
        applyingRemoteSync = true;
        try {
          tasteStore.importState(mergedTaste, { notify: false });
        } finally {
          applyingRemoteSync = false;
        }
      }
      const remoteTasteDifferent =
        !cloudRow ||
        JSON.stringify(mergedTaste) !== JSON.stringify(cloudRow.taste_json ?? {}) ||
        meta.tasteUpdatedAtMs > remoteTasteMs;
      const nextTasteMs = Math.max(meta.tasteUpdatedAtMs, remoteTasteMs, Date.now());

      if (pushSettingsNeeded || remoteTasteDifferent) {
        const nowIso = new Date().toISOString();
        const { error: pushStateErr } = await client.from('user_cloud_state').upsert(
          {
            user_id: userId,
            settings_json: nextSettingsBundle,
            taste_json: mergedTaste,
            settings_updated_at: nextSettingsIso,
            taste_updated_at: new Date(nextTasteMs).toISOString(),
            updated_at: nowIso,
          },
          { onConflict: 'user_id' },
        );
        if (pushStateErr) throw new Error(pushStateErr.message);
        writeSyncMeta(userId, {
          settingsUpdatedAtMs: Date.parse(nextSettingsIso) || Date.now(),
          tasteUpdatedAtMs: nextTasteMs,
        });
      }

      store.setSyncState({
        syncStatus: 'synced',
        lastSyncedAtMs: Date.now(),
        syncError: null,
      });
    } catch (err) {
      store.setSyncState({
        syncStatus: 'error',
        syncError: err instanceof Error ? err.message : 'Cloud sync failed.',
      });
    } finally {
      inflightSync = null;
    }
  })();

  return inflightSync;
}

/**
 * Hydrates BitChord Account on mount, syncs immediately after sign-in, and debounces
 * local mutations (My Albums, settings, AutoPlay taste, listening stats) to Supabase.
 */
export function useBitChordCloudSync(): void {
  const status = useBitChordAccount((s) => s.status);
  const userId = useBitChordAccount((s) => s.session?.userId ?? null);

  useEffect(() => {
    void useBitChordAccount.getState().hydrate();
    if (!isTauriDesktop()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void desktopApi
      .onBitChordAccountChanged((view) => {
        if (active) useBitChordAccount.getState().applyDesktopSessionView(view);
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (status !== 'signed_in' || !userId) {
      if (status === 'signed_out') {
        useYtLinkStore.getState().clearLinkStateOnSignOut();
      }
      return;
    }

    void syncBitChordCloud();
    void useYtLinkStore.getState().syncCloudYouTubeOnSignIn();

    let debounceTimer: number | null = null;
    const scheduleSync = () => {
      if (applyingRemoteSync) return;
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        void syncBitChordCloud();
      }, DEBOUNCE_SYNC_MS);
    };

    let unlistenYtMeta: (() => void) | undefined;
    let ytMetaActive = true;
    if (isTauriDesktop()) {
      void desktopApi
        .onSessionMetaChanged(() => {
          if (ytMetaActive) void useYtLinkStore.getState().handleLocalSessionMetaChanged();
        })
        .then((fn) => {
          if (ytMetaActive) unlistenYtMeta = fn;
          else fn();
        });
    }

    const unsubAlbums = useCustomAlbums.subscribe((state, prev) => {
      if (state.albums !== prev.albums && state.loaded) {
        scheduleSync();
      }
    });

    const unsubUi = useUi.subscribe((state, prev) => {
      if (
        state.theme !== prev.theme ||
        state.backgroundStyle !== prev.backgroundStyle ||
        state.sidebarCompact !== prev.sidebarCompact ||
        state.windowStartupMode !== prev.windowStartupMode ||
        state.minimizeToTray !== prev.minimizeToTray ||
        state.guitarChordsEnabled !== prev.guitarChordsEnabled
      ) {
        if (!applyingRemoteSync) markLocalSettingsDirty(userId);
        scheduleSync();
      }
    });

    const unsubPlayer = usePlayer.subscribe((state, prev) => {
      if (
        state.autoplay !== prev.autoplay ||
        state.autoplayMode !== prev.autoplayMode ||
        state.autoplayQueueSize !== prev.autoplayQueueSize ||
        state.crossfadeSec !== prev.crossfadeSec ||
        state.automix !== prev.automix ||
        state.automixBars !== prev.automixBars ||
        state.automixPerformance !== prev.automixPerformance ||
        state.showNerdStats !== prev.showNerdStats ||
        state.playbackRate !== prev.playbackRate ||
        state.eq !== prev.eq ||
        state.balance !== prev.balance ||
        state.loudnessNormalization !== prev.loudnessNormalization ||
        state.skipSilence !== prev.skipSilence ||
        state.spatialAudio !== prev.spatialAudio ||
        state.streamingQuality !== prev.streamingQuality ||
        state.outputPrecision !== prev.outputPrecision
      ) {
        if (!applyingRemoteSync) markLocalSettingsDirty(userId);
        scheduleSync();
      }
    });

    const unsubTaste = subscribeTasteChanges(() => {
      if (!applyingRemoteSync) markLocalTasteDirty(userId);
      scheduleSync();
    });

    const unsubStats = statsApi.onUpdated(() => {
      scheduleSync();
    });

    const periodicTimer = window.setInterval(() => {
      void syncBitChordCloud();
    }, PERIODIC_SYNC_MS);

    return () => {
      ytMetaActive = false;
      unlistenYtMeta?.();
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      window.clearInterval(periodicTimer);
      unsubAlbums();
      unsubUi();
      unsubPlayer();
      unsubTaste();
      unsubStats();
    };
  }, [status, userId]);
}
