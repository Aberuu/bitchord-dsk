// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    useUi.setState({
      quickSignInOpen: false,
      quickSignInRemindedThisRun: false,
      mandatoryUpdateLocked: false,
    });
    vi.spyOn(desktopApi, 'onSessionMetaChanged').mockResolvedValue(() => {});
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    queryClient.clear();
    useUi.setState({
      quickSignInOpen: false,
      quickSignInRemindedThisRun: false,
      mandatoryUpdateLocked: false,
    });
    vi.restoreAllMocks();
  });

  it('auto-opens with 6-Digit Code input boxes (no random code display or 1-Key tokens), submits authSignInWithCode, and honors Keep me signed in checklist', async () => {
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

    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Sign in to BitChord');
    expect(dialog?.textContent).not.toContain('1-Key Session');
    expect(dialog?.textContent).not.toContain('BC1K-');
    expect(dialog?.textContent).not.toContain('Copy link');
    expect(dialog?.querySelectorAll('.ring-key')).toHaveLength(0);

    const codeInputs = Array.from(
      host.querySelectorAll('#signin-code-input input[data-slot-index]'),
    ) as HTMLInputElement[];
    expect(codeInputs).toHaveLength(6);
    expect(codeInputs.every((i) => i.value === '')).toBe(true);

    const checkbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(false);

    const googleBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sign in with Google'),
    ) as HTMLButtonElement;
    expect(
      Boolean(googleBtn.compareDocumentPosition(checkbox) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    await act(async () => {
      setControlValue(codeInputs[0]!, '7');
      setControlValue(codeInputs[1]!, 'K');
      setControlValue(codeInputs[2]!, '4');
      setControlValue(codeInputs[3]!, '9');
      setControlValue(codeInputs[4]!, 'M');
      setControlValue(codeInputs[5]!, 'P');
      checkbox.click();
    });

    expect(checkbox.checked).toBe(true);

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
