import { create } from 'zustand';
import {
  desktopApi,
  isTauriDesktop,
  type BitChordAccountSession,
  type BitChordAccountSessionView,
  type DesktopSessionPersistence,
} from '@/desktop/tauriBridge';
import {
  createBitChordSupabaseClient,
  invokeBitChordAuth,
} from './supabaseClient';

export type AccountAuthStatus = 'loading' | 'signed_out' | 'signed_in';
export type AccountSyncStatus = 'idle' | 'syncing' | 'synced' | 'error';

interface EdgeAuthResponse {
  session: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
  };
  profile: {
    userId: string;
    username: string;
    email: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

export interface RegisterInput {
  email: string;
  username: string;
  password: string;
  displayName?: string;
  keepSignedIn: boolean;
}

export interface LoginInput {
  identifier: string;
  password: string;
  keepSignedIn: boolean;
}

export interface VerifyPasswordResetInput {
  identifier: string;
  token: string;
  newPassword: string;
  keepSignedIn: boolean;
}

interface BitChordAccountStore {
  status: AccountAuthStatus;
  session: BitChordAccountSession | null;
  persistence: DesktopSessionPersistence;
  syncStatus: AccountSyncStatus;
  lastSyncedAtMs: number | null;
  syncError: string | null;

  hydrate: () => Promise<BitChordAccountSession | null>;
  applyDesktopSessionView: (view: BitChordAccountSessionView) => void;
  checkUsername: (username: string) => Promise<{ available: boolean; normalized: string }>;
  register: (input: RegisterInput) => Promise<BitChordAccountSession>;
  login: (input: LoginInput) => Promise<BitChordAccountSession>;
  requestPasswordReset: (identifier: string) => Promise<{ ok: boolean; maskedEmail: string | null }>;
  verifyPasswordReset: (input: VerifyPasswordResetInput) => Promise<BitChordAccountSession>;
  ensureFreshAccessToken: () => Promise<string | null>;
  updateDisplayName: (displayName: string) => Promise<BitChordAccountSession>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  promoteSession: () => Promise<void>;
  signOut: () => Promise<void>;
  setSyncState: (patch: {
    syncStatus?: AccountSyncStatus;
    lastSyncedAtMs?: number | null;
    syncError?: string | null;
  }) => void;
}

const WEB_SESSION_KEY = 'bitchord:account-session:v1';
const REFRESH_LEEWAY_SEC = 60;

let inflightHydration: Promise<BitChordAccountSession | null> | null = null;
let inflightRefresh: Promise<string | null> | null = null;

function combineAuthResponse(res: EdgeAuthResponse): BitChordAccountSession {
  return {
    userId: res.profile.userId,
    username: res.profile.username,
    email: res.profile.email,
    displayName: res.profile.displayName || res.profile.username,
    avatarUrl: res.profile.avatarUrl ?? null,
    accessToken: res.session.accessToken,
    refreshToken: res.session.refreshToken,
    expiresAt: res.session.expiresAt,
  };
}

function readWebSession(): BitChordAccountSessionView {
  try {
    const tempRaw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(WEB_SESSION_KEY) : null;
    if (tempRaw) {
      return { session: JSON.parse(tempRaw) as BitChordAccountSession, persistence: 'temporary' };
    }
    const permRaw = typeof localStorage !== 'undefined' ? localStorage.getItem(WEB_SESSION_KEY) : null;
    if (permRaw) {
      return { session: JSON.parse(permRaw) as BitChordAccountSession, persistence: 'persistent' };
    }
  } catch {
    // Ignore corrupt or blocked browser storage.
  }
  return { session: null, persistence: 'signed_out' };
}

function writeWebSession(session: BitChordAccountSession | null, keepSignedIn: boolean): DesktopSessionPersistence {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(WEB_SESSION_KEY);
    if (typeof localStorage !== 'undefined') localStorage.removeItem(WEB_SESSION_KEY);
    if (!session) return 'signed_out';
    if (keepSignedIn && typeof localStorage !== 'undefined') {
      localStorage.setItem(WEB_SESSION_KEY, JSON.stringify(session));
      return 'persistent';
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(WEB_SESSION_KEY, JSON.stringify(session));
      return 'temporary';
    }
  } catch {
    // Ignore storage quota errors in restricted webviews.
  }
  return session ? 'temporary' : 'signed_out';
}

async function saveSessionToHost(
  session: BitChordAccountSession,
  keepSignedIn: boolean,
): Promise<BitChordAccountSessionView> {
  if (isTauriDesktop()) {
    return desktopApi.bitchordAccountSaveSession(session, keepSignedIn);
  }
  const persistence = writeWebSession(session, keepSignedIn);
  return { session, persistence };
}

async function clearSessionFromHost(): Promise<void> {
  if (isTauriDesktop()) {
    await desktopApi.bitchordAccountClearSession();
  } else {
    writeWebSession(null, false);
  }
}

function isInvalidRefreshError(err: { status?: number; message?: string } | null | undefined): boolean {
  if (!err) return false;
  if (err.status === 400 || err.status === 401 || err.status === 403) return true;
  const msg = (err.message ?? '').toLowerCase();
  return (
    msg.includes('invalid refresh token') ||
    msg.includes('refresh_token_not_found') ||
    msg.includes('invalid_grant') ||
    msg.includes('revoked')
  );
}

export const useBitChordAccount = create<BitChordAccountStore>()((set, get) => ({
  status: 'loading',
  session: null,
  persistence: 'signed_out',
  syncStatus: 'idle',
  lastSyncedAtMs: null,
  syncError: null,

  hydrate() {
    if (inflightHydration) return inflightHydration;
    inflightHydration = (async () => {
      try {
        const view = isTauriDesktop()
          ? await desktopApi.bitchordAccountGetSession()
          : readWebSession();
        if (view.session) {
          set({
            status: 'signed_in',
            session: view.session,
            persistence: view.persistence === 'signed_out' ? 'persistent' : view.persistence,
          });
          return view.session;
        }
        set({
          status: 'signed_out',
          session: null,
          persistence: 'signed_out',
        });
        return null;
      } catch {
        set({
          status: 'signed_out',
          session: null,
          persistence: 'signed_out',
        });
        return null;
      } finally {
        inflightHydration = null;
      }
    })();
    return inflightHydration;
  },

  applyDesktopSessionView(view) {
    if (view.session) {
      set({
        status: 'signed_in',
        session: view.session,
        persistence: view.persistence === 'signed_out' ? 'persistent' : view.persistence,
      });
    } else {
      set({
        status: 'signed_out',
        session: null,
        persistence: 'signed_out',
        syncStatus: 'idle',
        syncError: null,
      });
    }
  },

  checkUsername(username) {
    return invokeBitChordAuth<{ available: boolean; normalized: string }>({
      action: 'check-username',
      username: username.trim(),
    });
  },

  async register({ email, username, password, displayName, keepSignedIn }) {
    const res = await invokeBitChordAuth<EdgeAuthResponse>({
      action: 'register',
      email: email.trim(),
      username: username.trim(),
      password,
      displayName: displayName?.trim() || undefined,
    });
    const session = combineAuthResponse(res);
    const saved = await saveSessionToHost(session, keepSignedIn);
    set({
      status: 'signed_in',
      session: saved.session ?? session,
      persistence: saved.persistence,
      syncStatus: 'idle',
      syncError: null,
    });
    return saved.session ?? session;
  },

  async login({ identifier, password, keepSignedIn }) {
    const res = await invokeBitChordAuth<EdgeAuthResponse>({
      action: 'login',
      identifier: identifier.trim(),
      password,
    });
    const session = combineAuthResponse(res);
    const saved = await saveSessionToHost(session, keepSignedIn);
    set({
      status: 'signed_in',
      session: saved.session ?? session,
      persistence: saved.persistence,
      syncStatus: 'idle',
      syncError: null,
    });
    return saved.session ?? session;
  },

  requestPasswordReset(identifier) {
    return invokeBitChordAuth<{ ok: boolean; maskedEmail: string | null }>({
      action: 'request-password-reset',
      identifier: identifier.trim(),
    });
  },

  async verifyPasswordReset({ identifier, token, newPassword, keepSignedIn }) {
    const res = await invokeBitChordAuth<EdgeAuthResponse>({
      action: 'verify-password-reset',
      identifier: identifier.trim(),
      token,
      newPassword,
    });
    const session = combineAuthResponse(res);
    const saved = await saveSessionToHost(session, keepSignedIn);
    set({
      status: 'signed_in',
      session: saved.session ?? session,
      persistence: saved.persistence,
      syncStatus: 'idle',
      syncError: null,
    });
    return saved.session ?? session;
  },

  async ensureFreshAccessToken() {
    const current = get().session;
    if (!current) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (current.expiresAt - nowSec > REFRESH_LEEWAY_SEC) {
      return current.accessToken;
    }

    if (inflightRefresh) return inflightRefresh;
    inflightRefresh = (async () => {
      try {
        const client = createBitChordSupabaseClient();
        const { data, error } = await client.auth.refreshSession({
          refresh_token: current.refreshToken,
        });
        if (error || !data.session) {
          if (isInvalidRefreshError(error)) {
            await clearSessionFromHost().catch(() => {});
            set({
              status: 'signed_out',
              session: null,
              persistence: 'signed_out',
              syncStatus: 'idle',
              syncError: 'Session expired. Please sign in again.',
            });
          }
          return null;
        }

        const updated: BitChordAccountSession = {
          ...current,
          accessToken: data.session.access_token,
          refreshToken: data.session.refresh_token,
          expiresAt: data.session.expires_at ?? nowSec + 3600,
        };
        const keepSignedIn = get().persistence === 'persistent';
        await saveSessionToHost(updated, keepSignedIn);
        set({ status: 'signed_in', session: updated });
        return updated.accessToken;
      } catch {
        return null;
      } finally {
        inflightRefresh = null;
      }
    })();
    return inflightRefresh;
  },

  async updateDisplayName(displayName) {
    const clean = displayName.trim().slice(0, 48);
    if (!clean) throw new Error('Display name cannot be empty.');
    const token = await get().ensureFreshAccessToken();
    const current = get().session;
    if (!token || !current) throw new Error('Sign in to your BitChord account first.');

    const client = createBitChordSupabaseClient(token);
    const { error } = await client
      .from('profiles')
      .update({
        display_name: clean,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', current.userId);
    if (error) {
      throw new Error(error.message || 'Could not update display name.');
    }

    const updated: BitChordAccountSession = { ...current, displayName: clean };
    const keepSignedIn = get().persistence === 'persistent';
    await saveSessionToHost(updated, keepSignedIn);
    set({ session: updated });
    return updated;
  },

  async changePassword(currentPassword, newPassword) {
    const current = get().session;
    if (!current) throw new Error('Sign in to your BitChord account first.');
    if (newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters.');
    }

    // Re-authenticate with current password first so unauthorized changes fail cleanly.
    const verifyRes = await invokeBitChordAuth<EdgeAuthResponse>({
      action: 'login',
      identifier: current.email,
      password: currentPassword,
    }).catch(() => {
      throw new Error('Current password is incorrect.');
    });

    const verifiedSession = combineAuthResponse(verifyRes);
    const client = createBitChordSupabaseClient();
    const { error: setSessionErr } = await client.auth.setSession({
      access_token: verifiedSession.accessToken,
      refresh_token: verifiedSession.refreshToken,
    });
    if (setSessionErr) {
      throw new Error(setSessionErr.message || 'Could not authorize password update.');
    }

    const { data, error: updateErr } = await client.auth.updateUser({
      password: newPassword,
    });
    if (updateErr) {
      throw new Error(updateErr.message || 'Could not update password.');
    }

    const { data: sessionRes } = await client.auth.getSession();
    const finalSession: BitChordAccountSession = {
      ...verifiedSession,
      accessToken: sessionRes.session?.access_token ?? verifiedSession.accessToken,
      refreshToken: sessionRes.session?.refresh_token ?? verifiedSession.refreshToken,
      expiresAt: sessionRes.session?.expires_at ?? verifiedSession.expiresAt,
      email: data.user?.email ?? verifiedSession.email,
    };

    const keepSignedIn = get().persistence === 'persistent';
    await saveSessionToHost(finalSession, keepSignedIn);
    set({ status: 'signed_in', session: finalSession });
  },

  async promoteSession() {
    const current = get().session;
    if (!current) return;
    if (isTauriDesktop()) {
      const view = await desktopApi.bitchordAccountPromoteSession();
      set({
        session: view.session ?? current,
        persistence: view.persistence,
      });
      return;
    }
    const persistence = writeWebSession(current, true);
    set({ persistence });
  },

  async signOut() {
    const current = get().session;
    await clearSessionFromHost().catch(() => {});
    if (current?.accessToken) {
      const client = createBitChordSupabaseClient(current.accessToken);
      void client.auth.signOut().catch(() => {});
    }
    set({
      status: 'signed_out',
      session: null,
      persistence: 'signed_out',
      syncStatus: 'idle',
      lastSyncedAtMs: null,
      syncError: null,
    });
  },

  setSyncState(patch) {
    set((s) => ({
      syncStatus: patch.syncStatus ?? s.syncStatus,
      lastSyncedAtMs: patch.lastSyncedAtMs !== undefined ? patch.lastSyncedAtMs : s.lastSyncedAtMs,
      syncError: patch.syncError !== undefined ? patch.syncError : s.syncError,
    }));
  },
}));
