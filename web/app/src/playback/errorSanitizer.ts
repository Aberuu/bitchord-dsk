const LOOPBACK_URL_PATTERN = /https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[^\s]*)?/gi;
const SHAKA_REFUSAL_PATTERN = /\bShaka\s+1001\s+HTTP\s+(401|403)\b/i;

/**
 * Summarizes a stream URL for logs without exposing loopback proxy tokens,
 * signatures, PO tokens, or other query secrets.
 */
export function sanitizePlaybackUri(raw: string): string {
  try {
    let parsed = new URL(raw);
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (isLoopback) {
      const inner = parsed.searchParams.get('url');
      if (!inner) return '[loopback]';
      parsed = new URL(inner);
    }
    const client = parsed.searchParams.get('c')?.toUpperCase();
    return client ? `c=${client} host=${parsed.host}` : `host=${parsed.host}`;
  } catch {
    const redacted = redactLoopbackUrls(raw);
    return redacted.slice(0, 80);
  }
}

/** Strips loopback proxy URLs and session tokens from arbitrary error strings. */
export function redactLoopbackUrls(message: string): string {
  return message.replace(LOOPBACK_URL_PATTERN, '[local-stream]');
}

/** Returns a safe, concise error message suitable for player UI state. */
export function sanitizeUiErrorMessage(raw: string): string {
  const refusal = SHAKA_REFUSAL_PATTERN.exec(raw);
  if (refusal) {
    return `Stream blocked (HTTP ${refusal[1]})`;
  }
  const redacted = redactLoopbackUrls(raw).trim();
  if (!redacted || redacted.includes('[local-stream]')) {
    return 'Could not play this track';
  }
  return redacted;
}
