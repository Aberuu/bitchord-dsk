// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useUi } from '@/state/ui';
import AppearanceSettingsPage from './AppearanceSettingsPage';
import SettingsPage from './SettingsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/desktop/tauriBridge', () => ({
  isTauriDesktop: () => false,
  getBootstrapSnapshot: () => ({ version: '1.70.1' }),
  desktopApi: {
    updaterGetPrefs: vi.fn(),
    updaterSetPrefs: vi.fn(),
    checkForUpdates: vi.fn(),
  },
}));

vi.mock('@/desktop/useAudioPipeline', () => ({
  useAudioPipeline: () => ({ shortSubtitle: '48 kHz' }),
}));

vi.mock('@/extension/useYtAuth', () => ({
  useYtAuth: () => ({ state: 'ready', auth: { active: null } }),
}));

vi.mock('@/party/useParty', () => ({
  useParty: () => ({ code: null }),
}));

vi.mock('@/desktop/UpdateBannerAndGate', () => ({
  publishUpdateResult: vi.fn(),
}));

describe('Hidden Guitar Chords settings gate and search', () => {
  let host: HTMLDivElement;
  let root: Root;
  let qc: QueryClient;

  beforeEach(() => {
    localStorage.clear();
    useUi.setState({ guitarChordsEnabled: false });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('defaults Guitar Chords to OFF in Appearance settings and persists toggle changes', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <AppearanceSettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(host.textContent).toContain('Hidden & Experimental');
    const toggle = Array.from(host.querySelectorAll<HTMLLabelElement>('label'))
      .find((l) => l.textContent?.includes('Guitar Chords'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(toggle).toBeTruthy();
    expect(toggle!.checked).toBe(false);

    await act(async () => {
      toggle!.click();
    });
    expect(useUi.getState().guitarChordsEnabled).toBe(true);
    expect(localStorage.getItem('bitchord:guitar-chords-enabled')).toBe('1');
  });

  it('surfaces Guitar Chords when searching Settings for guitar or transpose', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <SettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

    for (const term of ['guitar', 'transpose']) {
      await act(async () => {
        setter.call(input, term);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(host.textContent).toContain('Guitar Chords (Hidden)');
    }
  });
});
