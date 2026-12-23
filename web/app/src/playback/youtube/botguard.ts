// BotGuard and WebPO tokens, ported from googlevideo's sabr-shaka-example
// (src/BotguardService.ts) and Kira, https://github.com/LuanRT, MIT License.
//
// Desktop Create goes through the Rust bridge without Origin/Referer so tauri.localhost
// does not degrade the token at 60s; GenerateIT always sends YouTube's Origin via bridge.

import type { BotGuardClient } from 'bgutils-js/botguard';
import type { IBotguardClientSideBgChallenge, WebPoSignalOutput } from 'bgutils-js/shared-types';
import type { WebPoMinter } from 'bgutils-js/webpo';
import { desktopApi, isTauriDesktop } from '@/desktop/tauriBridge';
import { getBridge } from '@/extension/bridge';
import { timed, trackLog } from '../trackLog';

const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';

/** Renew the integrity token this long before its stated lifetime ends (PoTokenWebView: 10 minutes). */
const RENEW_MARGIN_MS = 10 * 60_000;
/** Only if GenerateIT ever omits the lifetime; a conservative guess, not a measured value. */
const DEFAULT_TTL_MS = 60 * 60_000;
const JNN_TIMEOUT_MS = 15_000;
const MAX_CACHED_TOKENS = 256;
const NATIVE_RETRY_COOLDOWN_MS = 60_000;

class BotguardService {
  private client?: BotGuardClient;
  private challenge?: IBotguardClientSideBgChallenge;
  private minter?: WebPoMinter;
  private nativeReady = false;
  private nativeFailedUntil = 0;
  private expiresAt = 0;
  private generation = 0;
  private initializing: Promise<void> | null = null;
  /** Minted tokens by content binding (the videoId): one BotGuard run serves a track's whole session. */
  private tokens = new Map<string, string>();

  /** Starts BotGuard if it isn't running or its integrity token is about to lapse. Safe to call often. */
  init(): Promise<void> {
    if ((this.minter || this.nativeReady) && Date.now() < this.expiresAt - RENEW_MARGIN_MS) return Promise.resolve();
    if (!this.initializing) {
      const gen = this.generation;
      const run = timed('BotGuard init', null, () => this.setup(gen)).finally(() => {
        if (this.initializing === run) this.initializing = null;
      });
      this.initializing = run;
    }
    return this.initializing;
  }

  private resetInPage(): void {
    this.generation += 1;
    this.expiresAt = 0;
    this.initializing = null;
    this.tokens.clear();
    this.dispose();
  }

  /** Forces the next mint to fetch a fresh integrity token and discard cached tokens. */
  invalidate(): void {
    this.nativeReady = false;
    this.nativeFailedUntil = 0;
    this.resetInPage();
    if (isTauriDesktop()) {
      void desktopApi.ytPoTokenInvalidate().catch(() => {});
    }
  }

  private async setup(gen: number): Promise<void> {
    this.dispose();
    if (isTauriDesktop() && Date.now() >= this.nativeFailedUntil) {
      try {
        const ttlSec = await desktopApi.ytPoTokenWarm();
        if (gen !== this.generation) return;
        const effectiveTtl = typeof ttlSec === 'number' && ttlSec > 0 ? ttlSec : DEFAULT_TTL_MS / 1000;
        this.nativeReady = true;
        this.expiresAt = Date.now() + effectiveTtl * 1000;
        this.tokens.clear();
        trackLog.i(`BotGuard ready via youtube.com worker; integrity token valid for ${Math.round(effectiveTtl / 60)} min`);
        return;
      } catch (nativeError) {
        this.nativeReady = false;
        this.nativeFailedUntil = Date.now() + NATIVE_RETRY_COOLDOWN_MS;
        trackLog.w(`Native youtube.com PoToken worker failed (${String(nativeError)}); falling back to in-page BotGuard`);
      }
    }
    const bridge = getBridge();
    if (!bridge) throw new Error('BotGuard needs the extension to request an integrity token');
    const [{ buildURL, GOOG_API_KEY }, { BotGuardClient, parseChallengeData }, { WebPoMinter }] = await Promise.all([
      import('bgutils-js/utils'),
      import('bgutils-js/botguard'),
      import('bgutils-js/webpo'),
    ]);
    if (gen !== this.generation) return;
    const headers = {
      'content-type': 'application/json+protobuf',
      'x-goog-api-key': GOOG_API_KEY,
      'x-user-agent': 'grpc-web-javascript/0.1',
    };

    const createUrl = buildURL('Create', true);
    const createBody = JSON.stringify([REQUEST_KEY]);
    const fetchCreateDirect = async (): Promise<Record<string, unknown>> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), JNN_TIMEOUT_MS);
      try {
        const challengeResponse = await fetch(createUrl, {
          method: 'POST',
          headers,
          body: createBody,
          signal: controller.signal,
        });
        if (!challengeResponse.ok) throw new Error(`Create answered ${challengeResponse.status}`);
        return (await challengeResponse.json()) as Record<string, unknown>;
      } finally {
        clearTimeout(timer);
      }
    };
    const fetchCreateViaBridge = async (): Promise<Record<string, unknown>> => {
      const bridged = await bridge.call(
        'yt.fetch',
        {
          url: createUrl,
          method: 'POST',
          headers,
          body: createBody,
        },
        { timeoutMs: JNN_TIMEOUT_MS },
      );
      if (bridged.status !== 200) throw new Error(`Create answered ${bridged.status}`);
      return JSON.parse(bridged.body) as Record<string, unknown>;
    };

    let rawChallenge: Record<string, unknown>;
    if (bridge.transport === 'tauri') {
      try {
        rawChallenge = await fetchCreateViaBridge();
      } catch (bridgeError) {
        trackLog.w(`BotGuard Create bridge fetch failed (${String(bridgeError)}); trying direct fetch`);
        rawChallenge = await fetchCreateDirect();
      }
    } else {
      try {
        rawChallenge = await fetchCreateDirect();
      } catch (directError) {
        trackLog.w(`BotGuard Create direct fetch failed (${String(directError)}); trying bridge`);
        rawChallenge = await fetchCreateViaBridge();
      }
    }
    if (gen !== this.generation) return;
    const challenge = parseChallengeData(rawChallenge);
    if (!challenge) throw new Error('BotGuard returned no challenge');
    this.challenge = challenge;

    const interpreter = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (!interpreter) throw new Error(`No BotGuard interpreter (hash ${challenge.interpreterHash})`);
    if (!document.getElementById(challenge.interpreterHash!)) {
      const script = document.createElement('script');
      script.type = 'text/javascript';
      script.id = challenge.interpreterHash!;
      script.textContent = interpreter;
      document.head.appendChild(script);
    }

    const client = await BotGuardClient.create({
      globalObject: globalThis,
      globalName: challenge.globalName,
      program: challenge.program,
    });
    if (gen !== this.generation) {
      client.shutdown();
      return;
    }
    this.client = client;

    const webPoSignalOutput: WebPoSignalOutput = [];
    const botguardResponse = await client.snapshot({ webPoSignalOutput });
    if (gen !== this.generation) return;
    const integrityResponse = await bridge.call(
      'yt.fetch',
      {
        url: buildURL('GenerateIT', true),
        method: 'POST',
        headers,
        body: JSON.stringify([REQUEST_KEY, botguardResponse]),
      },
      { timeoutMs: JNN_TIMEOUT_MS },
    );
    if (gen !== this.generation) return;
    if (integrityResponse.status !== 200) throw new Error(`GenerateIT answered ${integrityResponse.status}`);
    const [integrityToken, ttlSeconds] = JSON.parse(integrityResponse.body) as [string?, number?];
    if (!integrityToken) throw new Error(`No integrity token (interpreter ${challenge.interpreterHash})`);

    const minter = await WebPoMinter.create({ integrityToken }, webPoSignalOutput);
    if (gen !== this.generation) return;
    this.minter = minter;
    this.expiresAt = Date.now() + (typeof ttlSeconds === 'number' ? ttlSeconds * 1000 : DEFAULT_TTL_MS);
    this.tokens.clear();
    trackLog.i(`BotGuard ready; integrity token valid for ${Math.round((this.expiresAt - Date.now()) / 60_000)} min`);
  }

  /**
   * A placeholder token YouTube accepts while the real one is minted, so a
   * VOD never waits on BotGuard to start (Kira's approach).
   */
  async coldStartToken(contentBinding: string): Promise<string> {
    const { createColdStartToken } = await import('bgutils-js/webpo');
    return createColdStartToken(contentBinding);
  }

  /**
   * The real WebPO token for [contentBinding], minted once and remembered. A
   * mint that fails gets one retry on a fresh BotGuard, as PoTokenGenerator does.
   */
  async mint(contentBinding: string): Promise<string | undefined> {
    const known = this.tokens.get(contentBinding);
    if (known && Date.now() < this.expiresAt - RENEW_MARGIN_MS) return known;
    if (isTauriDesktop() && Date.now() >= this.nativeFailedUntil) {
      const gen = this.generation;
      try {
        const token = await desktopApi.ytPoTokenMint(contentBinding);
        if (token && gen === this.generation) {
          this.nativeReady = true;
          if (this.expiresAt < Date.now() + RENEW_MARGIN_MS) {
            this.expiresAt = Date.now() + DEFAULT_TTL_MS;
          }
          if (this.tokens.size >= MAX_CACHED_TOKENS) {
            const oldest = this.tokens.keys().next().value;
            if (oldest !== undefined) this.tokens.delete(oldest);
          }
          this.tokens.set(contentBinding, token);
          trackLog.d('WebPO token minted via youtube.com worker', contentBinding);
          return token;
        }
        if (token) return token;
      } catch (nativeError) {
        if (gen === this.generation) {
          this.nativeReady = false;
          this.nativeFailedUntil = Date.now() + NATIVE_RETRY_COOLDOWN_MS;
        }
        trackLog.w(`Native PoToken mint failed (${String(nativeError)}); falling back to in-page BotGuard`, contentBinding);
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt > 0) this.resetInPage();
        await this.init();
        if (!this.minter) throw new Error('BotGuard minter unavailable after init');
        const token = await this.minter.mintAsWebsafeString(contentBinding);
        if (this.tokens.size >= MAX_CACHED_TOKENS) {
          const oldest = this.tokens.keys().next().value;
          if (oldest !== undefined) this.tokens.delete(oldest);
        }
        this.tokens.set(contentBinding, token);
        trackLog.d('WebPO token minted', contentBinding);
        return token;
      } catch (error) {
        trackLog.w(`WebPO mint failed (attempt ${attempt + 1}): ${String(error)}`, contentBinding);
      }
    }
    return undefined;
  }

  private dispose() {
    this.client?.shutdown();
    this.client = undefined;
    this.minter = undefined;
    if (this.challenge?.interpreterHash) document.getElementById(this.challenge.interpreterHash)?.remove();
    this.challenge = undefined;
  }
}

export const botguard = new BotguardService();
