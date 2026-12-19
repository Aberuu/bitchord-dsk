// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBitChordAccount } from '@/account/accountStore';
import { useYtLinkStore } from '@/account/ytLinkSync';
import { desktopApi, type DesktopSessionMeta } from '@/desktop/tauriBridge';
import { extensionQueryKey } from '@/extension/useExtension';
import { ytAuthQueryKey } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import { useUi } from '@/state/ui';
import { QuickSignInModal } from './QuickSignInModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setControlValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function pasteText(target: Element, text: string): void {
  const ev = new Event('paste', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent & {
    clipboardData: { items: DataTransferItem[]; getData: (type: string) => string };
  };
  Object.defineProperty(ev, 'clipboardData', {
    value: {
      items: [],
      getData: (type: string) => (type === 'text' || type === 'text/plain' ? text : ''),
    },
  });
  target.dispatchEvent(ev);
}

function seedSignedOutState(): void {
  queryClient.setQueryData(extensionQueryKey, {
    info: { capabilities: ['yt.auth'] },
    bridge: {
      call: vi.fn(),
      subscribe: () => () => {},
    },
  });
  queryClient.setQueryData(ytAuthQueryKey, {
    browserSignedIn: false,
    connected: true,
    signedIn: false,
    accounts: [],
    active: null,
    problem: null,
  });
}

describe('QuickSignInModal', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    queryClient.clear();
    seedSignedOutState();
    localStorage.clear();
    sessionStorage.clear();
    useBitChordAccount.setState({
      status: 'signed_out',
      session: null,
      persistence: 'signed_out',
      syncStatus: 'idle',
      lastSyncedAtMs: null,
      syncError: null,
    });
    useUi.setState({
      quickSignInOpen: false,
      quickSignInInitialView: 'signin',
      quickSignInRemindedThisRun: false,
      mandatoryUpdateLocked: false,
    });
    useYtLinkStore.getState().clearLinkStateOnSignOut();
    vi.spyOn(desktopApi, 'onSessionMetaChanged').mockResolvedValue(() => {});
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    queryClient.clear();
    useUi.setState({
      quickSignInOpen: false,
      quickSignInInitialView: 'signin',
      quickSignInRemindedThisRun: false,
      mandatoryUpdateLocked: false,
    });
    vi.restoreAllMocks();
  });

  it('opens on BitChord Account tab by default, supports username/email login, Create Account, and 6-digit OTP password reset', async () => {
    const loginSpy = vi.spyOn(useBitChordAccount.getState(), 'login').mockResolvedValue({
      userId: 'usr-1',
      username: 'aberuu',
      email: 'aberuu@example.com',
      displayName: 'Aberuu',
      avatarUrl: null,
      accessToken: 'jwt',
      refreshToken: 'ref',
      expiresAt: 1_900_000_000,
    });
    const resetReqSpy = vi
      .spyOn(useBitChordAccount.getState(), 'requestPasswordReset')
      .mockResolvedValue({ ok: true, maskedEmail: 'a***@example.com' });

    const meta: DesktopSessionMeta = {
      persistence: 'signed_out',
      source: null,
      skipSignInPrompt: false,
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QuickSignInModal forceDesktop initialSessionMeta={meta} />
        </QueryClientProvider>,
      );
    });

    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Sign in to BitChord');

    const idInput = host.querySelector('#bc-signin-id') as HTMLInputElement;
    const pwInput = host.querySelector('#bc-signin-pw') as HTMLInputElement;
    expect(idInput).not.toBeNull();
    expect(pwInput).not.toBeNull();

    // Navigate to Register view and back via Forgot password?
    const createLink = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create an account'),
    ) as HTMLButtonElement;
    await act(async () => {
      createLink.click();
    });
    expect(host.querySelector('#bc-reg-email')).not.toBeNull();
    expect(host.querySelector('#bc-reg-username')).not.toBeNull();

    const signInLink = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Sign in',
    ) as HTMLButtonElement;
    await act(async () => {
      signInLink.click();
    });

    const forgotBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Forgot password?'),
    ) as HTMLButtonElement;
    await act(async () => {
      forgotBtn.click();
    });

    const resetIdInput = host.querySelector('#bc-reset-id') as HTMLInputElement;
    expect(resetIdInput).not.toBeNull();
    await act(async () => {
      setControlValue(resetIdInput, 'aberuu');
      (
        Array.from(host.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('Send 6-Digit Code'),
        ) as HTMLButtonElement
      ).click();
    });
    expect(resetReqSpy).toHaveBeenCalledWith('aberuu');
    expect(host.querySelector('#reset-otp-input')).not.toBeNull();

    // Return to sign in and submit credentials.
    const changeBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Change email/username'),
    ) as HTMLButtonElement;
    await act(async () => {
      changeBtn.click();
    });
    const backBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Back to sign in'),
    ) as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
    });

    const nextIdInput = host.querySelector('#bc-signin-id') as HTMLInputElement;
    const nextPwInput = host.querySelector('#bc-signin-pw') as HTMLInputElement;
    await act(async () => {
      setControlValue(nextIdInput, 'aberuu');
      setControlValue(nextPwInput, 'MySecretPass1');
    });

    const submitSignInBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.getAttribute('type') === 'submit' && b.textContent?.includes('Sign In'),
    ) as HTMLButtonElement;
    await act(async () => {
      submitSignInBtn.click();
    });

    expect(loginSpy).toHaveBeenCalledWith({
      identifier: 'aberuu',
      password: 'MySecretPass1',
      keepSignedIn: true,
    });
    expect(host.textContent).toContain('Connect YouTube Music?');
    const laterBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Later',
    ) as HTMLButtonElement;
    expect(laterBtn).toBeDefined();
    await act(async () => {
      laterBtn.click();
    });
    expect(useUi.getState().quickSignInOpen).toBe(false);
  });

  it('starts interactive YouTube Music connect from the post-login prompt and closes immediately when cloud sync restores a session', async () => {
    vi.spyOn(useBitChordAccount.getState(), 'login').mockImplementation(async () => {
      const session = {
        userId: 'usr-1',
        username: 'aberuu',
        email: 'aberuu@example.com',
        displayName: 'Aberuu',
        avatarUrl: null,
        accessToken: 'jwt',
        refreshToken: 'ref',
        expiresAt: 1_900_000_000,
      };
      useBitChordAccount.setState({ status: 'signed_in', session, persistence: 'persistent' });
      return session;
    });
    const syncSpy = vi
      .spyOn(useYtLinkStore.getState(), 'syncCloudYouTubeOnSignIn')
      .mockResolvedValueOnce({ restored: false, ytSignedIn: false })
      .mockResolvedValueOnce({ restored: true, ytSignedIn: true });
    const connectSpy = vi
      .spyOn(useYtLinkStore.getState(), 'beginInteractiveYouTubeConnect')
      .mockResolvedValue(undefined);

    useUi.setState({ quickSignInOpen: true });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QuickSignInModal
            forceDesktop
            initialSessionMeta={{ persistence: 'signed_out', source: null, skipSignInPrompt: true }}
          />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      setControlValue(host.querySelector('#bc-signin-id') as HTMLInputElement, 'aberuu');
      setControlValue(host.querySelector('#bc-signin-pw') as HTMLInputElement, 'MySecretPass1');
    });
    await act(async () => {
      (
        Array.from(host.querySelectorAll('button')).find(
          (b) => b.getAttribute('type') === 'submit' && b.textContent?.includes('Sign In'),
        ) as HTMLButtonElement
      ).click();
    });

    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Connect YouTube Music?');
    expect(host.textContent).toContain('@aberuu');
    expect(host.querySelector('[role="tablist"]')).toBeNull();

    const connectBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Connect YouTube Music',
    ) as HTMLButtonElement;
    await act(async () => {
      connectBtn.click();
    });

    expect(connectSpy).toHaveBeenCalledWith(true);
    expect(useUi.getState().quickSignInOpen).toBe(false);

    // Second sign-in where cloud restore succeeds skips the prompt and closes directly.
    useBitChordAccount.setState({ status: 'signed_out', session: null, persistence: 'signed_out' });
    useUi.setState({ quickSignInOpen: true, quickSignInInitialView: 'signin' });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QuickSignInModal
            forceDesktop
            initialSessionMeta={{ persistence: 'signed_out', source: null, skipSignInPrompt: true }}
          />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      setControlValue(host.querySelector('#bc-signin-id') as HTMLInputElement, 'aberuu');
      setControlValue(host.querySelector('#bc-signin-pw') as HTMLInputElement, 'MySecretPass1');
    });
    await act(async () => {
      (
        Array.from(host.querySelectorAll('button')).find(
          (b) => b.getAttribute('type') === 'submit' && b.textContent?.includes('Sign In'),
        ) as HTMLButtonElement
      ).click();
    });

    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain('Connect YouTube Music?');
    expect(useUi.getState().quickSignInOpen).toBe(false);
  });

  it('does not auto-prompt on startup when already signed into a BitChord Account', async () => {
    useBitChordAccount.setState({
      status: 'signed_in',
      session: {
        userId: 'usr-1',
        username: 'aberuu',
        email: 'aberuu@example.com',
        displayName: 'Aberuu',
        avatarUrl: null,
        accessToken: 'jwt',
        refreshToken: 'ref',
        expiresAt: 1_900_000_000,
      },
      persistence: 'persistent',
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QuickSignInModal
            forceDesktop
            initialSessionMeta={{ persistence: 'signed_out', source: null, skipSignInPrompt: false }}
          />
        </QueryClientProvider>,
      );
    });

    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it('switches to 6-Digit Code tab, submits authSignInWithCode, and honors Keep me signed in checklist', async () => {
    const signInCodeSpy = vi.spyOn(desktopApi, 'authSignInWithCode').mockResolvedValue({
      auth: {
        browserSignedIn: true,
        connected: true,
        signedIn: true,
        accounts: [],
        active: {
          id: 'ch-1',
          name: 'Demo Listener',
          handle: '@demo',
          avatarUrl: null,
          brand: false,
          authUser: '0',
        },
        problem: null,
      },
      persistence: 'persistent',
    });

    const meta: DesktopSessionMeta = {
      persistence: 'signed_out',
      source: null,
      skipSignInPrompt: false,
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QuickSignInModal forceDesktop initialSessionMeta={meta} />
        </QueryClientProvider>,
      );
    });

    const codeTab = Array.from(host.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes('6-Digit Code'),
    ) as HTMLButtonElement;
    await act(async () => {
      codeTab.click();
    });

    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).not.toContain('1-Key Session');
    expect(dialog?.textContent).not.toContain('BC1K-');

    const codeInputs = Array.from(
      host.querySelectorAll('#signin-code-input input[data-slot-index]'),
    ) as HTMLInputElement[];
    expect(codeInputs).toHaveLength(6);

    const checkbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    await act(async () => {
      setControlValue(codeInputs[0]!, '7');
      setControlValue(codeInputs[1]!, 'K');
      setControlValue(codeInputs[2]!, '4');
      setControlValue(codeInputs[3]!, '9');
      setControlValue(codeInputs[4]!, 'M');
      setControlValue(codeInputs[5]!, 'P');
    });

    const submitBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sign In with Code'),
    ) as HTMLButtonElement;

    await act(async () => {
      submitBtn.click();
    });

    expect(signInCodeSpy).toHaveBeenCalledWith('7K4-9MP', true);
    expect(useUi.getState().quickSignInOpen).toBe(false);
  });

  it('switches to Scan QR tab, exposes camera & QR image upload, and calls authSignInWithQr on QR payload paste', async () => {
    const signInQrSpy = vi.spyOn(desktopApi, 'authSignInWithQr').mockResolvedValue({
      auth: {
        browserSignedIn: true,
        connected: true,
        signedIn: true,
        accounts: [],
        active: {
          id: 'ch-1',
          name: 'QR Listener',
          handle: '@qr',
          avatarUrl: null,
          brand: false,
          authUser: '0',
        },
        problem: null,
      },
      persistence: 'temporary',
    });

    useUi.setState({ quickSignInOpen: true });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QuickSignInModal
            forceDesktop
            initialSessionMeta={{ persistence: 'signed_out', source: null, skipSignInPrompt: true }}
          />
        </QueryClientProvider>,
      );
    });

    const qrTab = Array.from(host.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes('Scan QR'),
    ) as HTMLButtonElement;

    await act(async () => {
      qrTab.click();
    });

    const panel = host.querySelector('[role="tabpanel"][aria-label="Scan QR code sign-in"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('Use Camera');
    expect(panel?.textContent).toContain('Choose QR Image');

    const checkbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    if (checkbox.checked) {
      await act(async () => {
        checkbox.click();
      });
    }

    const qrUri =
      'bitchord://pair?v=1&h=192.168.1.42&p=48221&id=offer123&k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&c=7K49MP';
    await act(async () => {
      pasteText(panel!, qrUri);
    });

    expect(signInQrSpy).toHaveBeenCalledWith(qrUri, false);
    expect(useUi.getState().quickSignInOpen).toBe(false);
  });

  it('Remind me later dismisses only for this run while Continue without signing in persists skipSignInPrompt', async () => {
    const skipSpy = vi.spyOn(desktopApi, 'authSetSkipSignInPrompt').mockResolvedValue({
      persistence: 'signed_out',
      source: null,
      skipSignInPrompt: true,
    });

    useUi.setState({ quickSignInOpen: true });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QuickSignInModal
            forceDesktop
            initialSessionMeta={{ persistence: 'signed_out', source: null, skipSignInPrompt: true }}
          />
        </QueryClientProvider>,
      );
    });

    const remindBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Remind me later'),
    ) as HTMLButtonElement;

    await act(async () => {
      remindBtn.click();
    });

    expect(useUi.getState().quickSignInOpen).toBe(false);
    expect(useUi.getState().quickSignInRemindedThisRun).toBe(true);
    expect(skipSpy).not.toHaveBeenCalled();

    await act(async () => {
      useUi.getState().setQuickSignInOpen(true);
    });

    const continueBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Continue without signing in'),
    ) as HTMLButtonElement;

    await act(async () => {
      continueBtn.click();
    });

    expect(skipSpy).toHaveBeenCalledWith(true);
    expect(useUi.getState().quickSignInOpen).toBe(false);
  });
});
