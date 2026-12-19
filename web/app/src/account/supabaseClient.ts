import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { config } from '@/config';

export const USERNAME_RE = /^[a-zA-Z0-9._-]{3,24}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MIN_PASSWORD_LEN = 8;

export function isValidUsernameFormat(username: string): boolean {
  return USERNAME_RE.test(username.trim());
}

export function isValidEmailFormat(email: string): boolean {
  return EMAIL_RE.test(email.trim());
}

/**
 * Creates a stateless Supabase client (no localStorage token persistence) because BitChord
 * secures session tokens inside the desktop DPAPI vault or memory-only temporary overlay.
 */
export function createBitChordSupabaseClient(accessToken?: string): SupabaseClient {
  return createClient(config.supabaseUrl, config.supabasePublishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    ...(accessToken
      ? {
          global: {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
        }
      : {}),
  });
}

export type BitChordAuthActionPayload =
  | { action: 'check-username'; username: string }
  | {
      action: 'register';
      email: string;
      username: string;
      password: string;
      displayName?: string;
    }
  | { action: 'login'; identifier: string; password: string }
  | { action: 'request-password-reset'; identifier: string }
  | {
      action: 'verify-password-reset';
      identifier: string;
      token: string;
      newPassword: string;
    }
  | { action: 'yt-link-status' }
  | {
      action: 'yt-link-save';
      cookieHeader: string;
      channelId?: string | null;
      accountLabel?: string | null;
    }
  | { action: 'yt-link-get' }
  | { action: 'yt-link-delete' };

export async function invokeBitChordAuth<TResponse>(
  payload: BitChordAuthActionPayload,
  accessToken?: string,
): Promise<TResponse> {
  const endpoint = `${config.supabaseUrl.replace(/\/+$/, '')}/functions/v1/bitchord-auth`;
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        apikey: config.supabasePublishableKey,
        Authorization: `Bearer ${accessToken ?? config.supabasePublishableKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error('Could not reach BitChord servers. Check your internet connection.');
  }

  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const serverMessage =
      parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `Authentication failed (${response.status}).`;
    throw new Error(serverMessage);
  }

  return parsed as TResponse;
}
