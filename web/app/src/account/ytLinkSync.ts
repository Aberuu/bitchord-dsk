import { create } from 'zustand';
import { desktopApi, isTauriDesktop } from '@/desktop/tauriBridge';
import { ytAuthQueryKey, ytAuthSnapshot } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import { useBitChordAccount } from './accountStore';
import { invokeBitChordAuth } from './supabaseClient';

export type YtLinkStatus = 'idle' | 'checking' | 'syncing' | 'error';

interface YtLinkStatusResponse {
  linked: boolean;
  accountLabel: string | null;
  channelId: string | null;
  updatedAt: string | null;
}

interface YtLinkGetResponse extends YtLinkStatusResponse {
  cookieHeader: string | null;
}

interface YtLinkSaveResponse extends YtLinkStatusResponse {
  ok: boolean;
}

export interface SyncOnSignInResult {
  restored: boolean;
  ytSignedIn: boolean;
}

interface YtLinkStore {
  cloudLinked: boolean;
  cloudAccountLabel: string | null;
  cloudChannelId: string | null;
  cloudUpdatedAt: string | null;
  linkStatus: YtLinkStatus;
  linkError: string | null;
  pendingConnectUpload: boolean;
  localConflictAvailable: boolean;

  refreshCloudLinkStatus: () => Promise<YtLinkStatusResponse | null>;
  syncCloudYouTubeOnSignIn: () => Promise<SyncOnSignInResult>;
  pushCurrentYouTubeToCloud: () => Promise<boolean>;
  restoreYouTubeFromCloud: () => Promise<boolean>;
  unlinkYouTubeFromCloud: () => Promise<void>;
  beginInteractiveYouTubeConnect: (keepSignedIn?: boolean) => Promise<void>;
  handleLocalSessionMetaChanged: () => Promise<void>;
  clearLinkStateOnSignOut: () => void;
}

const INITIAL_STATE = {
  cloudLinked: false,
  cloudAccountLabel: null as string | null,
  cloudChannelId: null as string | null,
  cloudUpdatedAt: null as string | null,
  linkStatus: 'idle' as YtLinkStatus,
  linkError: null as string | null,
  pendingConnectUpload: false,
  localConflictAvailable: false,
};

function labelForCurrentYtSession(): { channelId: string | null; accountLabel: string | null } {
  const snap = ytAuthSnapshot();
  const active = snap.active;
  const account = active
    ? snap.accounts.find((a) => a.authUser === active.authUser) ?? null
    : snap.accounts[0] ?? null;
  const label = account?.email ?? active?.name ?? account?.name ?? null;
  return {
    channelId: active?.id ?? null,
    accountLabel: label,
  };
}

async function requireAccountToken(): Promise<string | null> {
  const account = useBitChordAccount.getState();
  if (account.status !== 'signed_in' || !account.session) return null;
  return account.ensureFreshAccessToken();
}

export const useYtLinkStore = create<YtLinkStore>()((set, get) => ({
  ...INITIAL_STATE,

  async refreshCloudLinkStatus() {
    const token = await requireAccountToken();
    if (!token) return null;
    set({ linkStatus: 'checking', linkError: null });
    try {
      const res = await invokeBitChordAuth<YtLinkStatusResponse>(
        { action: 'yt-link-status' },
        token,
      );
      set({
        cloudLinked: res.linked,
        cloudAccountLabel: res.accountLabel,
        cloudChannelId: res.channelId,
        cloudUpdatedAt: res.updatedAt,
        linkStatus: 'idle',
        linkError: null,
      });
      return res;
    } catch (err) {
      set({
        linkStatus: 'error',
        linkError: err instanceof Error ? err.message : 'Could not check YouTube cloud link.',
      });
      return null;
    }
  },

  async syncCloudYouTubeOnSignIn() {
    const status = await get().refreshCloudLinkStatus();
    if (!isTauriDesktop()) {
      const ytSignedIn = ytAuthSnapshot().signedIn;
      return { restored: false, ytSignedIn };
    }

    let localExport: Awaited<ReturnType<typeof desktopApi.ytExportSessionPayload>> = null;
    try {
      localExport = await desktopApi.ytExportSessionPayload();
    } catch {
      localExport = null;
    }
    const localSignedIn = Boolean(localExport);

    if (status?.linked && !localSignedIn) {
      const restored = await get().restoreYouTubeFromCloud();
      return { restored, ytSignedIn: restored };
    }

    if (status?.linked && localSignedIn) {
      // Keep the existing local YouTube session untouched until the user chooses which to keep.
      set({ localConflictAvailable: true });
      return { restored: false, ytSignedIn: true };
    }

    set({ localConflictAvailable: false });
    return { restored: false, ytSignedIn: localSignedIn };
  },

  async pushCurrentYouTubeToCloud() {
    if (!isTauriDesktop()) return false;
    const token = await requireAccountToken();
    if (!token) {
      set({ pendingConnectUpload: false });
      return false;
    }

    set({ linkStatus: 'syncing', linkError: null });
    try {
      const exported = await desktopApi.ytExportSessionPayload();
      if (!exported?.cookieHeader) {
        set({
          pendingConnectUpload: false,
          linkStatus: 'error',
          linkError: 'Sign in to YouTube Music on this PC first.',
        });
        return false;
      }
      const meta = labelForCurrentYtSession();
      const channelId = exported.selectedChannelId ?? meta.channelId;
      const res = await invokeBitChordAuth<YtLinkSaveResponse>(
        {
          action: 'yt-link-save',
          cookieHeader: exported.cookieHeader,
          channelId,
          accountLabel: meta.accountLabel,
        },
        token,
      );
      set({
        cloudLinked: res.linked,
        cloudAccountLabel: res.accountLabel ?? meta.accountLabel,
        cloudChannelId: res.channelId ?? channelId,
        cloudUpdatedAt: res.updatedAt,
        linkStatus: 'idle',
        linkError: null,
        pendingConnectUpload: false,
        localConflictAvailable: false,
      });
      return true;
    } catch (err) {
      set({
        pendingConnectUpload: false,
        linkStatus: 'error',
        linkError:
          err instanceof Error ? err.message : 'Could not save YouTube Music link to cloud.',
      });
      return false;
    }
  },

  async restoreYouTubeFromCloud() {
    if (!isTauriDesktop()) return false;
    const token = await requireAccountToken();
    if (!token) return false;

    set({ linkStatus: 'syncing', linkError: null });
    try {
      const res = await invokeBitChordAuth<YtLinkGetResponse>({ action: 'yt-link-get' }, token);
      if (!res.linked || !res.cookieHeader) {
        set({
          cloudLinked: false,
          cloudAccountLabel: null,
          cloudChannelId: null,
          cloudUpdatedAt: null,
          localConflictAvailable: false,
          linkStatus: 'idle',
          linkError: null,
        });
        return false;
      }

      const keepSignedIn = useBitChordAccount.getState().persistence === 'persistent';
      const auth = await desktopApi.ytImportSessionPayload(
        res.cookieHeader,
        res.channelId,
        keepSignedIn,
      );
      queryClient.setQueryData(ytAuthQueryKey, auth);
      void queryClient.invalidateQueries({ queryKey: ytAuthQueryKey });
      void queryClient.invalidateQueries({ queryKey: ['desktop', 'session-meta'] });
      set({
        cloudLinked: true,
        cloudAccountLabel: res.accountLabel,
        cloudChannelId: res.channelId,
        cloudUpdatedAt: res.updatedAt,
        localConflictAvailable: false,
        linkStatus: 'idle',
        linkError: null,
      });
      return auth.signedIn;
    } catch (err) {
      set({
        linkStatus: 'error',
        linkError:
          err instanceof Error
            ? err.message
            : 'Google rejected the synced session. Reconnect YouTube Music on this PC.',
      });
      return false;
    }
  },

  async unlinkYouTubeFromCloud() {
    const token = await requireAccountToken();
    if (!token) return;
    set({ linkStatus: 'syncing', linkError: null });
    try {
      await invokeBitChordAuth<{ ok: boolean; linked: boolean }>(
        { action: 'yt-link-delete' },
        token,
      );
      // Keep local YouTube Music session active separately per user preference.
      set({
        cloudLinked: false,
        cloudAccountLabel: null,
        cloudChannelId: null,
        cloudUpdatedAt: null,
        localConflictAvailable: false,
        pendingConnectUpload: false,
        linkStatus: 'idle',
        linkError: null,
      });
    } catch (err) {
      set({
        linkStatus: 'error',
        linkError: err instanceof Error ? err.message : 'Could not unlink YouTube Music from cloud.',
      });
    }
  },

  async beginInteractiveYouTubeConnect(keepSignedIn) {
    if (!isTauriDesktop()) return;
    const bcAccount = useBitChordAccount.getState();
    const persist =
      keepSignedIn !== undefined ? keepSignedIn : bcAccount.persistence !== 'temporary';
    if (bcAccount.status === 'signed_in') {
      set({ pendingConnectUpload: true, linkError: null });
    }
    await desktopApi.openYtSignIn(persist);
  },

  async handleLocalSessionMetaChanged() {
    if (!isTauriDesktop()) return;
    const state = get();
    if (!state.pendingConnectUpload) return;
    if (useBitChordAccount.getState().status !== 'signed_in') {
      set({ pendingConnectUpload: false });
      return;
    }
    const exported = await desktopApi.ytExportSessionPayload().catch(() => null);
    if (!exported?.cookieHeader) return;
    await get().pushCurrentYouTubeToCloud();
  },

  clearLinkStateOnSignOut() {
    set({ ...INITIAL_STATE });
  },
}));
