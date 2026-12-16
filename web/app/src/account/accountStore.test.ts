// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBitChordAccount } from './accountStore';

const mockRefreshSession = vi.fn();

vi.mock('./supabaseClient', async () => {
  const actual = await vi.importActual<typeof import('./supabaseClient')>('./supabaseClient');
  return {
    ...actual,
    createBitChordSupabaseClient: () => ({
      auth: {
        refreshSession: mockRefreshSession,
        signOut: vi.fn().mockResolvedValue({}),
      },
    }),
  };
});

function makeAuthResponse(username: string, email: string, expiresAt = Math.floor(Date.now() / 1000) + 3600) {
  return {
    session: {
      accessToken: `access-${username}`,
      refreshToken: `refresh-${username}`,
      expiresAt,
    },
    profile: {
      userId: 'user-uuid-1',
      username,
      email,
      displayName: username,
      avatarUrl: null,
    },
  };
}

describe('BitChord Account store', () => {
  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    mockRefreshSession.mockReset();
    await useBitChordAccount.getState().signOut();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers with email + username + password and persists session when keepSignedIn is true', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(makeAuthResponse('abelfirst', 'abel@example.com')), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const session = await useBitChordAccount.getState().register({
      email: 'abel@example.com',
      username: 'abelfirst',
      password: 'Password123',
      keepSignedIn: true,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body));
    expect(body).toMatchObject({
      action: 'register',
      email: 'abel@example.com',
      username: 'abelfirst',
      password: 'Password123',
    });

    expect(session.username).toBe('abelfirst');
    expect(useBitChordAccount.getState().status).toBe('signed_in');
    expect(useBitChordAccount.getState().persistence).toBe('persistent');
    expect(localStorage.getItem('bitchord:account-session:v1')).toContain('abelfirst');
  });

  it('logs in using either username or the registered email', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify(makeAuthResponse('abelfirst', 'abel@example.com')), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await useBitChordAccount.getState().login({
      identifier: 'abelfirst',
      password: 'Password123',
      keepSignedIn: false,
    });
    expect(useBitChordAccount.getState().persistence).toBe('temporary');
    expect(sessionStorage.getItem('bitchord:account-session:v1')).toContain('abelfirst');

    await useBitChordAccount.getState().signOut();
    expect(useBitChordAccount.getState().status).toBe('signed_out');

    await useBitChordAccount.getState().login({
      identifier: 'abel@example.com',
      password: 'Password123',
      keepSignedIn: true,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String((fetchSpy.mock.calls[1]![1] as RequestInit).body));
    expect(secondBody).toEqual({
      action: 'login',
      identifier: 'abel@example.com',
      password: 'Password123',
    });
    expect(useBitChordAccount.getState().status).toBe('signed_in');
  });

  it('requests a 6-digit recovery OTP and verifies password reset to sign in with the new password', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, maskedEmail: 'a***@example.com' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeAuthResponse('abelfirst', 'abel@example.com')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const req = await useBitChordAccount.getState().requestPasswordReset('abelfirst');
    expect(req.maskedEmail).toBe('a***@example.com');

    const updatedSession = await useBitChordAccount.getState().verifyPasswordReset({
      identifier: 'abelfirst',
      token: '482910',
      newPassword: 'NewPassword456',
      keepSignedIn: true,
    });

    expect(updatedSession.username).toBe('abelfirst');
    expect(useBitChordAccount.getState().status).toBe('signed_in');
    const secondBody = JSON.parse(String((fetchSpy.mock.calls[1]![1] as RequestInit).body));
    expect(secondBody).toEqual({
      action: 'verify-password-reset',
      identifier: 'abelfirst',
      token: '482910',
      newPassword: 'NewPassword456',
    });
  });

  it('refreshes expiring JWT access tokens transparently via refreshSession', async () => {
    const expiredSoon = Math.floor(Date.now() / 1000) + 15;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify(makeAuthResponse('abelfirst', 'abel@example.com', expiredSoon)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await useBitChordAccount.getState().login({
      identifier: 'abelfirst',
      password: 'Password123',
      keepSignedIn: true,
    });

    mockRefreshSession.mockResolvedValueOnce({
      data: {
        session: {
          access_token: 'fresh-access-jwt',
          refresh_token: 'fresh-refresh-tok',
          expires_at: Math.floor(Date.now() / 1000) + 7200,
        },
      },
      error: null,
    });

    const token = await useBitChordAccount.getState().ensureFreshAccessToken();
    expect(token).toBe('fresh-access-jwt');
    expect(useBitChordAccount.getState().session?.refreshToken).toBe('fresh-refresh-tok');
  });
});
