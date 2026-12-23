import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect, useRef } from 'react';
import { artworkAtPixels } from '@/lib/artwork';
import {
  getPlayhead,
  handleCastTrackEnded,
  handleNativeTrackEnded,
  onTrackEnded,
  syncNativePlayheadFromSnapshot,
  usePlayer,
} from '@/state/player';
import { useUi } from '@/state/ui';
import { queryClient } from '@/lib/queryClient';
import { botguard } from '@/playback/youtube/botguard';
import { registerCastHooks } from './castController';
import { useCast } from './castStore';
import { desktopApi, initDesktopBootstrap, isTauriDesktop } from './tauriBridge';
import { bindDesktopAudioHotplug, DESKTOP_AUDIO_SNAPSHOT_KEY } from './useDesktopAudioDevices';
import { useListeningRecorder } from './useListeningRecorder';

export function useDesktopIntegrations(): void {
  useListeningRecorder();
  const theme = useUi((s) => s.theme);
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const status = usePlayer((s) => s.status);
  const nativeActive = usePlayer((s) => s.nativeActive);
  const queue = usePlayer((s) => s.queue);
  const index = usePlayer((s) => s.index);

  const scrobbleRef = useRef<{
    videoId: string;
    startedAtMs: number;
    playedMs: number;
    lastTickMs: number;
    submitted: boolean;
  } | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      delete root.dataset.theme;
    } else {
      root.dataset.theme = theme;
    }
    if (isTauriDesktop()) {
      void getCurrentWindow()
        .setTheme(theme === 'system' ? null : theme)
        .catch(() => {});
    }
  }, [theme]);

  useEffect(() => {
    void useCast.getState().refreshSupport();
    const refreshCast = () => {
      void useCast.getState().refreshSupport();
    };
    window.addEventListener('online', refreshCast);
    window.addEventListener('offline', refreshCast);
    window.addEventListener('focus', refreshCast);

    if (!isTauriDesktop()) {
      return () => {
        window.removeEventListener('online', refreshCast);
        window.removeEventListener('offline', refreshCast);
        window.removeEventListener('focus', refreshCast);
      };
    }

    void initDesktopBootstrap().then((info) => {
      if (info) {
        useUi.getState().syncMinimizeToTrayFromDesktop(info.minimizeToTray);
        if (info.windowStartupMode) {
          useUi.getState().syncWindowStartupModeFromDesktop(info.windowStartupMode);
        }
        // Pre-warm BotGuard on desktop boot so the first track mints a WebPO token immediately.
        void botguard.init().catch(() => {});
      }
    });
    void desktopApi
      .castGetState()
      .then((castState) => {
        useCast.getState().applySessionEvent(castState);
      })
      .catch(() => {});

    const unbindHotplug = bindDesktopAudioHotplug();
    const unbindCastHooks = registerCastHooks();
    let unlistenMedia: (() => void) | undefined;
    let unlistenNativeEnd: (() => void) | undefined;
    let unlistenCastState: (() => void) | undefined;
    let unlistenCastEnd: (() => void) | undefined;
    let active = true;
    void desktopApi
      .onMediaAction((ev) => {
        const p = usePlayer.getState();
        switch (ev.action) {
          case 'play':
            if (p.status !== 'playing') p.togglePlay();
            break;
          case 'pause':
            // Ignore OS SMTC pause echoes fired while loading or refreshing WinRT metadata.
            if (
              p.status === 'loading' ||
              Date.now() - Math.max(metadataUpdatedAtRef.current, lastTrackTransitionAtRef.current) < 1200
            ) {
              break;
            }
            if (p.status === 'playing' || p.status === 'buffering') p.togglePlay();
            break;
          case 'stop':
            // Windows and Bluetooth receivers can emit spurious Stop events while resetting metadata.
            if (
              p.status === 'loading' ||
              Date.now() - Math.max(metadataUpdatedAtRef.current, lastTrackTransitionAtRef.current) < 1500
            ) {
              break;
            }
            if (p.status === 'playing' || p.status === 'buffering') p.togglePlay();
            break;
          case 'toggle':
            p.togglePlay();
            break;
          case 'next':
            p.next();
            break;
          case 'previous':
            p.previous();
            break;
          case 'seek':
            if (typeof ev.positionMs === 'number') p.seek(ev.positionMs / 1000);
            break;
        }
      })
      .then((fn) => {
        if (active) unlistenMedia = fn;
        else fn();
      });
    void desktopApi
      .onNativeTrackEnded((trackId) => {
        if (active) handleNativeTrackEnded(trackId);
      })
      .then((fn) => {
        if (active) unlistenNativeEnd = fn;
        else fn();
      });
    void desktopApi
      .onCastState((castState) => {
        if (!active) return;
        useCast.getState().applySessionEvent(castState);
        if (castState.connected) {
          if (castState.status === 'playing') {
            usePlayer.setState({ status: 'playing', error: null });
          } else if (castState.status === 'paused') {
            usePlayer.setState({ status: 'paused' });
          } else if (castState.status === 'buffering' || castState.status === 'loading') {
            usePlayer.setState({ status: 'buffering' });
          }
        }
      })
      .then((fn) => {
        if (active) unlistenCastState = fn;
        else fn();
      });
    void desktopApi
      .onCastTrackEnded((trackId) => {
        if (active) handleCastTrackEnded(trackId);
      })
      .then((fn) => {
        if (active) unlistenCastEnd = fn;
        else fn();
      });
    return () => {
      active = false;
      window.removeEventListener('online', refreshCast);
      window.removeEventListener('offline', refreshCast);
      window.removeEventListener('focus', refreshCast);
      unbindHotplug();
      unbindCastHooks();
      unlistenMedia?.();
      unlistenNativeEnd?.();
      unlistenCastState?.();
      unlistenCastEnd?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauriDesktop() || !nativeActive) return;
    const id = window.setInterval(() => {
      void desktopApi
        .audioSnapshot()
        .then((snap) => {
          queryClient.setQueryData(DESKTOP_AUDIO_SNAPSHOT_KEY, snap);
          syncNativePlayheadFromSnapshot(snap);
        })
        .catch(() => {});
    }, 1000);
    return () => window.clearInterval(id);
  }, [nativeActive]);

  const lastMetadataKeyRef = useRef('');
  const lastVideoIdRef = useRef<string | null>(null);
  const metadataUpdatedAtRef = useRef(0);
  const lastTrackTransitionAtRef = useRef(0);
  const lastSmtcPlaybackSyncAtRef = useRef(0);

  useEffect(() => {
    if (!isTauriDesktop() || !nowPlaying) return;
    if (status === 'loading' || lastVideoIdRef.current !== nowPlaying.videoId) {
      lastVideoIdRef.current = nowPlaying.videoId;
      lastTrackTransitionAtRef.current = Date.now();
    }
    const waitingForFinalMeta =
      status === 'loading' && nowPlaying.durationSec <= 0 && nowPlaying.streamInfo === null;
    const entry = queue[index]?.track;
    const album = entry?.videoId === nowPlaying.videoId ? entry.album?.name ?? null : null;
    const coverUrl = nowPlaying.artworkUrl ? artworkAtPixels(nowPlaying.artworkUrl, 512) : null;
    const durationMs = nowPlaying.durationSec > 0 ? Math.round(nowPlaying.durationSec * 1000) : null;
    const metadataKey = `${nowPlaying.videoId}|${nowPlaying.title}|${nowPlaying.artist}|${album ?? ''}|${coverUrl ?? ''}|${durationMs ?? 0}`;

    if (!waitingForFinalMeta && lastMetadataKeyRef.current !== metadataKey) {
      lastMetadataKeyRef.current = metadataKey;
      metadataUpdatedAtRef.current = Date.now();
      void desktopApi
        .smtcUpdateMetadata({
          title: nowPlaying.title,
          artist: nowPlaying.artist,
          album,
          coverUrl,
          durationMs,
        })
        .catch(() => {});
    }

    if (status === 'playing' && scrobbleRef.current?.videoId !== nowPlaying.videoId) {
      const startedAtMs = Date.now();
      scrobbleRef.current = {
        videoId: nowPlaying.videoId,
        startedAtMs,
        playedMs: 0,
        lastTickMs: startedAtMs,
        submitted: false,
      };
      void desktopApi
        .scrobbleNowPlaying({
          title: nowPlaying.title,
          artist: nowPlaying.artist,
          album,
          durationMs: nowPlaying.durationSec > 0 ? Math.round(nowPlaying.durationSec * 1000) : null,
          positionMs: 0,
          startedAtMs,
        })
        .catch(() => {});
    }
  }, [nowPlaying, queue, index, status]);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    const head = getPlayhead();
    lastSmtcPlaybackSyncAtRef.current = Date.now();
    void desktopApi
      .smtcUpdatePlayback({
        status,
        positionMs: head ? Math.round(head.sec * 1000) : null,
      })
      .catch(() => {});
  }, [status, nowPlaying?.videoId]);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    const syncSeeked = () => {
      const state = usePlayer.getState();
      const head = getPlayhead();
      if (!head) return;
      lastSmtcPlaybackSyncAtRef.current = Date.now();
      void desktopApi
        .smtcUpdatePlayback({ status: state.status, positionMs: Math.round(head.sec * 1000) })
        .catch(() => {});
    };
    window.addEventListener('seeked', syncSeeked, true);
    return () => window.removeEventListener('seeked', syncSeeked, true);
  }, []);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    const timer = window.setInterval(() => {
      const state = usePlayer.getState();
      if (state.sleepTimerEndMs && Date.now() >= state.sleepTimerEndMs) {
        if (state.status === 'playing' || state.status === 'buffering') state.togglePlay();
        state.setSleepTimer(null);
      }

      const head = getPlayhead();
      const nowMs = Date.now();
      if (state.status === 'playing' && head && nowMs - lastSmtcPlaybackSyncAtRef.current >= 15_000) {
        lastSmtcPlaybackSyncAtRef.current = nowMs;
        void desktopApi
          .smtcUpdatePlayback({ status: 'playing', positionMs: Math.round(head.sec * 1000) })
          .catch(() => {});
      }

      const tracker = scrobbleRef.current;
      const np = state.nowPlaying;
      if (!tracker || !np || tracker.videoId !== np.videoId || tracker.submitted) return;
      const now = Date.now();
      if (state.status === 'playing') {
        tracker.playedMs += Math.min(2000, now - tracker.lastTickMs);
      }
      tracker.lastTickMs = now;
      const durMs = np.durationSec * 1000;
      const thresholdMs = durMs > 30_000 ? Math.min(durMs / 2, 240_000) : 30_000;
      if (tracker.playedMs >= thresholdMs) {
        tracker.submitted = true;
        const entry = state.queue[state.index]?.track;
        const album = entry?.videoId === np.videoId ? entry.album?.name ?? null : null;
        void desktopApi
          .scrobbleSubmit({
            title: np.title,
            artist: np.artist,
            album,
            durationMs: durMs > 0 ? Math.round(durMs) : null,
            positionMs: head ? Math.round(head.sec * 1000) : null,
            startedAtMs: tracker.startedAtMs,
          })
          .catch(() => {});
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    return onTrackEnded(() => {
      const state = usePlayer.getState();
      if (state.sleepAfterTrack) {
        state.setSleepTimer(null);
        window.setTimeout(() => {
          const cur = usePlayer.getState();
          if (cur.status === 'playing' || cur.status === 'buffering') cur.togglePlay();
        }, 50);
      }
    });
  }, []);
}
