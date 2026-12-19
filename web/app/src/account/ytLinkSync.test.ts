// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBitChordAccount } from '@/account/accountStore';
import { ytAuthQueryKey } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';

const mockBridge = vi.hoisted(() => ({
  isTauriDesktop: vi.fn(() => true),
  ytExportSessionPayload: vi.fn(),
  ytImportSessionPayload: vi.fn(),
  openYtSignIn: vi.fn(),
  signOutYt: vi.fn(),
}));

const mockInvokeBitChordAuth = vi.hoisted(() => vi.fn());

vi.mock('@/desktop/tauriBridge', () => ({
  isTauriDesktop: () => mockBridge.isTauriDesktop(),
  desktopApi: {
    ytExportSessionPayload: (...args: unknown[]) => mockBridge.ytExportSessionPayload(...args),
    ytImportSessionPayload: (...args: unknown[]) => mockBridge.ytImportSessionPayload(...args),
    openYtSignIn: (...args: unknown[]) => mockBridge.openYtSignIn(...args),
    signOutYt: (...args: unknown[]) => mockBridge.signOutYt(...args),
  },
}));

vi.mock('@/account/supabaseClient', () => ({
  invokeBitChordAuth: (...args: unknown[]) => mockInvokeBitChordAuth(...args),
}));

import { useYtLinkStore } from './ytLinkSync';

const SIGNED_IN_YT_AUTH = {
  browserSignedIn: true,
  connected: true,
  signedIn: true,
  accounts: [
    {
      authUser: '0',
      name: 'Demo Listener',
      email: 'demo@gmail.com',
      channels: [
        {
          id: 'UC_DEMO',
          name: 'Demo Listener',
          handle: '@demo',
          avatarUrl: null,
          brand: false,
          authUser: '0',
        },
      ],
    },
  ],
  active: {
    id: 'UC_DEMO',
    name: 'Demo Listener',
    handle: '@demo',
    avatarUrl: null,
    brand: false,
    authUser: '0',
  },
  problem: null,
};

function seedBitChordSignedIn(): void {
  useBitChordAccount.setState({
    status: 'signed_in',
    persistence: 'persistent',
    session: {
      userId: 'usr-1',
      username: 'aberuu',
      email: 'aberuu@example.com',
      displayName: 'Aberuu',
      avatarUrl: null,
      accessToken: 'jwt-token',
      refreshToken: 'ref-token',
      expiresAt: 1_900_000_000,
    },
  });
  vi.spyOn(useBitChordAccount.getState(), 'ensureFreshAccessToken').mockResolvedValue('jwt-token');
}

describe('useYtLinkStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    mockBridge.isTauriDesktop.mockReturnValue(true);
    mockBridge.ytExportSessionPayload.mockResolvedValue(null);
    mockBridge.ytImportSessionPayload.mockResolvedValue(SIGNED_IN_YT_AUTH);
    mockBridge.openYtSignIn.mockResolvedValue(undefined);
    mockBridge.signOutYt.mockResolvedValue(undefined);
    useYtLinkStore.getState().clearLinkStateOnSignOut();
    seedBitChordSignedIn();
  });

  afterEach(() => {
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it('auto-restores cloud YouTube session when cloud is linked and local device is signed out', async () => {
    mockInvokeBitChordAuth
      .mockResolvedValueOnce({
        linked: true,
        accountLabel: 'demo@gmail.com',
        channelId: 'UC_DEMO',
        updatedAt: '2026-12-19T12:00:00Z',
      })
      .mockResolvedValueOnce({
        linked: true,
        cookieHeader: 'SAPISID=abc; __Secure-3PAPISID=def',
        accountLabel: 'demo@gmail.com',
        channelId: 'UC_DEMO',
        updatedAt: '2026-12-19T12:00:00Z',
      });

    const result = await useYtLinkStore.getState().syncCloudYouTubeOnSignIn();

    expect(result).toEqual({ restored: true, ytSignedIn: true });
    expect(mockBridge.ytImportSessionPayload).toHaveBeenCalledWith(
      'SAPISID=abc; __Secure-3PAPISID=def',
      'UC_DEMO',
      true,
    );
    expect(queryClient.getQueryData(ytAuthQueryKey)).toEqual(SIGNED_IN_YT_AUTH);
    expect(useYtLinkStore.getState().cloudLinked).toBe(true);
    expect(useYtLinkStore.getState().localConflictAvailable).toBe(false);
    expect(useYtLinkStore.getState().pendingConnectUpload).toBe(false);
  });

  it('flags localConflictAvailable without overwriting or uploading when both cloud and local have a session', async () => {
    mockInvokeBitChordAuth.mockResolvedValueOnce({
      linked: true,
      accountLabel: 'cloud@gmail.com',
      channelId: 'UC_CLOUD',
      updatedAt: '2026-12-19T12:00:00Z',
    });
    mockBridge.ytExportSessionPayload.mockResolvedValueOnce({
      cookieHeader: 'SAPISID=local; __Secure-3PAPISID=local2',
      selectedChannelId: 'UC_LOCAL',
    });

    const result = await useYtLinkStore.getState().syncCloudYouTubeOnSignIn();

    expect(result).toEqual({ restored: false, ytSignedIn: true });
    expect(mockBridge.ytImportSessionPayload).not.toHaveBeenCalled();
    expect(mockInvokeBitChordAuth).toHaveBeenCalledTimes(1);
    expect(useYtLinkStore.getState().localConflictAvailable).toBe(true);
  });

  it('returns ytSignedIn false when neither cloud nor local has a session', async () => {
    mockInvokeBitChordAuth.mockResolvedValueOnce({
      linked: false,
      accountLabel: null,
      channelId: null,
      updatedAt: null,
    });

    const result = await useYtLinkStore.getState().syncCloudYouTubeOnSignIn();

    expect(result).toEqual({ restored: false, ytSignedIn: false });
    expect(useYtLinkStore.getState().cloudLinked).toBe(false);
    expect(useYtLinkStore.getState().localConflictAvailable).toBe(false);
  });

  it('uploads current local session with bearer token and clears pendingConnectUpload', async () => {
    queryClient.setQueryData(ytAuthQueryKey, SIGNED_IN_YT_AUTH);
    mockBridge.ytExportSessionPayload.mockResolvedValueOnce({
      cookieHeader: 'SAPISID=abc; __Secure-3PAPISID=def',
      selectedChannelId: 'UC_DEMO',
    });
    mockInvokeBitChordAuth.mockResolvedValueOnce({
      ok: true,
      linked: true,
      accountLabel: 'demo@gmail.com',
      channelId: 'UC_DEMO',
      updatedAt: '2026-12-19T12:05:00Z',
    });

    await useYtLinkStore.getState().beginInteractiveYouTubeConnect(true);
    expect(useYtLinkStore.getState().pendingConnectUpload).toBe(true);
    expect(mockBridge.openYtSignIn).toHaveBeenCalledWith(true);

    const pushed = await useYtLinkStore.getState().pushCurrentYouTubeToCloud();

    expect(pushed).toBe(true);
    expect(mockInvokeBitChordAuth).toHaveBeenCalledWith(
      {
        action: 'yt-link-save',
        cookieHeader: 'SAPISID=abc; __Secure-3PAPISID=def',
        channelId: 'UC_DEMO',
        accountLabel: 'demo@gmail.com',
      },
      'jwt-token',
    );
    expect(useYtLinkStore.getState().pendingConnectUpload).toBe(false);
    expect(useYtLinkStore.getState().cloudLinked).toBe(true);
    expect(useYtLinkStore.getState().cloudAccountLabel).toBe('demo@gmail.com');
  });

  it('surfaces linkError cleanly when Google rejects a restored cloud cookie', async () => {
    mockInvokeBitChordAuth.mockResolvedValueOnce({
      linked: true,
      cookieHeader: 'SAPISID=expired',
      accountLabel: 'demo@gmail.com',
      channelId: 'UC_DEMO',
      updatedAt: '2026-12-19T12:00:00Z',
    });
    mockBridge.ytImportSessionPayload.mockRejectedValueOnce(
      new Error('Google rejected the synced session. Reconnect YouTube Music on this PC.'),
    );

    const restored = await useYtLinkStore.getState().restoreYouTubeFromCloud();

    expect(restored).toBe(false);
    expect(useYtLinkStore.getState().linkStatus).toBe('error');
    expect(useYtLinkStore.getState().linkError).toContain('Google rejected the synced session');
  });

  it('unlinks cloud row and clears sign-out state without calling signOutYt', async () => {
    useYtLinkStore.setState({
      cloudLinked: true,
      cloudAccountLabel: 'demo@gmail.com',
      cloudChannelId: 'UC_DEMO',
      cloudUpdatedAt: '2026-12-19T12:00:00Z',
    });
    mockInvokeBitChordAuth.mockResolvedValueOnce({ ok: true, linked: false });

    await useYtLinkStore.getState().unlinkYouTubeFromCloud();

    expect(mockInvokeBitChordAuth).toHaveBeenCalledWith({ action: 'yt-link-delete' }, 'jwt-token');
    expect(mockBridge.signOutYt).not.toHaveBeenCalled();
    expect(useYtLinkStore.getState().cloudLinked).toBe(false);

    useYtLinkStore.setState({ cloudLinked: true, cloudAccountLabel: 'demo@gmail.com' });
    useYtLinkStore.getState().clearLinkStateOnSignOut();

    expect(mockBridge.signOutYt).not.toHaveBeenCalled();
    expect(useYtLinkStore.getState().cloudLinked).toBe(false);
    expect(useYtLinkStore.getState().cloudAccountLabel).toBeNull();
  });

  it('ignores session-meta-changed events when pendingConnectUpload is false', async () => {
    await useYtLinkStore.getState().handleLocalSessionMetaChanged();
    expect(mockBridge.ytExportSessionPayload).not.toHaveBeenCalled();
    expect(mockInvokeBitChordAuth).not.toHaveBeenCalled();
  });
});
