// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CAST_SESSION, useCast } from '@/desktop/castStore';
import { desktopApi } from '@/desktop/tauriBridge';
import AppearanceSettingsPage from '@/pages/AppearanceSettingsPage';
import SettingsPage from '@/pages/SettingsPage';
import { CastModal } from '@/shell/CastModal';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('System Tray default OFF preference and Cast to TV modal', () => {
  let host: HTMLDivElement;
  let root: Root;
  let qc: QueryClient;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    Object.assign(window, { __TAURI_INTERNALS__: {} });

    useUi.setState({
      backgroundStyle: 'gradient',
      minimizeToTray: false,
      windowStartupMode: 'remember',
      castModalOpen: false,
      audioOutputOpen: false,
    });
    useCast.setState({
      support: {
        supported: true,
        reason: null,
        localIp: '192.168.1.25',
        adapterName: 'Wi-Fi',
        protocols: ['chromecast', 'dlna'],
      },
      session: DEFAULT_CAST_SESSION,
      devices: [],
      scanning: false,
      error: null,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    usePlayer.setState({ nowPlaying: null, queue: [], index: -1, status: 'idle' });
    useUi.setState({ backgroundStyle: 'gradient', minimizeToTray: false, windowStartupMode: 'remember', castModalOpen: false });
  });

  it('defaults minimizeToTray to false and syncs toggle between Settings and Appearance', () => {
    const spy = vi.spyOn(desktopApi, 'setMinimizeToTray').mockResolvedValue(true);

    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/settings']}>
            <SettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const checkboxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    const traySwitch = checkboxes.find((input) =>
      input.closest('label')?.textContent?.includes('Minimize to System Tray on Close'),
    )!;
    expect(traySwitch).toBeTruthy();
    expect(traySwitch.checked).toBe(false);

    act(() => {
      traySwitch.click();
    });
    expect(useUi.getState().minimizeToTray).toBe(true);
    expect(localStorage.getItem('bitchord:minimize-to-tray')).toBe('1');
    expect(spy).toHaveBeenCalledWith(true);

    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/settings/appearance']}>
            <AppearanceSettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const appTraySwitch = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((input) =>
      input.closest('label')?.textContent?.includes('Minimize to System Tray on Close'),
    )!;
    expect(appTraySwitch).toBeTruthy();
    expect(appTraySwitch.checked).toBe(true);
  });

  it('discovers receivers in CastModal, casts active local track, and disconnects cleanly', async () => {
    const tv = {
      id: 'dlna:uuid-tv-1',
      name: 'Living Room Smart TV',
      model: 'LG OLED',
      manufacturer: 'LG',
      protocol: 'dlna' as const,
      host: '192.168.1.90',
      port: 1920,
      avTransportUrl: 'http://192.168.1.90:1920/AVTransport/control',
      renderingControlUrl: null,
    };

    const discoverSpy = vi.spyOn(desktopApi, 'castDiscover').mockResolvedValue([tv]);
    const loadSpy = vi.spyOn(desktopApi, 'castLoadMedia').mockResolvedValue({
      connected: true,
      connecting: false,
      device: tv,
      trackId: 'local:test123',
      status: 'playing',
      positionSec: 0,
      durationSec: 180,
      volume: 1,
      muted: false,
      error: null,
    });
    const disconnectSpy = vi.spyOn(desktopApi, 'castDisconnect').mockResolvedValue(undefined);
    vi.spyOn(desktopApi, 'audioStop').mockResolvedValue(undefined);

    usePlayer.setState({
      nowPlaying: {
        videoId: 'local:test123',
        title: 'Midnight Track',
        artist: 'Test Artist',
        artworkUrl: null,
        durationSec: 180,
        streamInfo: 'FLAC',
        stream: null,
      },
      queue: [
        {
          entryId: 'e1',
          tier: 'user',
          source: { title: 'Local', type: 'other' },
          track: {
            videoId: 'local:test123',
            title: 'Midnight Track',
            artists: [{ name: 'Test Artist', id: null }],
            album: null,
            durationSec: 180,
            explicit: false,
            thumbnail: null,
            index: null,
            plays: null,
          },
        },
      ],
      index: 0,
      status: 'playing',
    });

    useUi.setState({ castModalOpen: true });

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/home']}>
            <CastModal />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    expect(discoverSpy).toHaveBeenCalledTimes(1);
    const deviceBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Living Room Smart TV'),
    )!;
    expect(deviceBtn).toBeTruthy();

    await act(async () => {
      deviceBtn.click();
      await Promise.resolve();
    });

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(useCast.getState().session.connected).toBe(true);
    expect(useUi.getState().castModalOpen).toBe(false);

    // Reopen CastModal while connected and stop casting.
    await act(async () => {
      useUi.setState({ castModalOpen: true });
      await Promise.resolve();
    });
    const stopBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Disconnect'),
    )!;
    expect(stopBtn).toBeTruthy();

    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });

    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(useCast.getState().session.connected).toBe(false);
  });

  it('shows minimalist Cast modal without FTI 331 copy, launches Windows Cast, and closes via Done', async () => {
    const winCastSpy = vi.spyOn(desktopApi, 'castOpenWindowsCast').mockResolvedValue(undefined);
    vi.spyOn(desktopApi, 'castDiscover').mockResolvedValue([]);

    useCast.setState({
      support: {
        supported: true,
        reason: null,
        localIp: null,
        adapterName: null,
        protocols: ['miracast'],
      },
      session: DEFAULT_CAST_SESSION,
      devices: [],
      scanning: false,
      error: null,
    });

    const { PlayerBar } = await import('@/shell/PlayerBar');

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/home']}>
            <PlayerBar />
            <CastModal />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    const barCastBtn = host.querySelector('button[aria-label="Cast to TV"]') as HTMLButtonElement;
    expect(barCastBtn).toBeTruthy();

    await act(async () => {
      barCastBtn.click();
      await Promise.resolve();
    });

    expect(useUi.getState().castModalOpen).toBe(true);
    expect(host.textContent).toContain('Play on a Chromecast or Google Cast speaker');
    expect(host.textContent).not.toContain('FTI 331');
    expect(host.textContent).not.toContain('Wi-Fi Direct');

    const winCastBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Windows Cast'),
    )!;
    const doneBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Done',
    )!;
    expect(winCastBtn).toBeTruthy();
    expect(doneBtn).toBeTruthy();

    await act(async () => {
      winCastBtn.click();
      await Promise.resolve();
    });

    expect(winCastSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      doneBtn.click();
      await Promise.resolve();
    });

    expect(useUi.getState().castModalOpen).toBe(false);
  });

  it('switches Background Style between Full Gradient (New) and Sidebar Only (Current) and persists it', () => {
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/settings/appearance']}>
            <AppearanceSettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const bgBtn = [...host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')].find((b) =>
      b.closest('label')?.textContent?.includes('Background Style'),
    )!;
    expect(bgBtn).toBeTruthy();
    expect(bgBtn.textContent).toContain('Full Gradient (New)');

    act(() => {
      bgBtn.click();
    });

    const sidebarItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')].find(
      (el) => el.textContent?.includes('Sidebar Only (Current)'),
    )!;
    expect(sidebarItem).toBeTruthy();

    act(() => {
      sidebarItem.click();
    });

    expect(useUi.getState().backgroundStyle).toBe('sidebar');
    expect(localStorage.getItem('bitchord:background-style')).toBe('sidebar');
    expect(bgBtn.textContent).toContain('Sidebar Only (Current)');

    act(() => {
      bgBtn.click();
    });

    const gradientItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')].find(
      (el) => el.textContent?.includes('Full Gradient (New)'),
    )!;
    expect(gradientItem).toBeTruthy();

    act(() => {
      gradientItem.click();
    });

    expect(useUi.getState().backgroundStyle).toBe('gradient');
    expect(localStorage.getItem('bitchord:background-style')).toBe('gradient');
  });

  it('updates Window Startup mode in AppearanceSettingsPage and persists to desktopApi & localStorage', () => {
    const spy = vi.spyOn(desktopApi, 'setWindowStartupMode').mockResolvedValue('maximized');

    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/settings/appearance']}>
            <AppearanceSettingsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const startupBtn = [...host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')].find((b) =>
      b.closest('label')?.textContent?.includes('Window Startup'),
    )!;
    expect(startupBtn).toBeTruthy();
    expect(startupBtn.textContent).toContain('Remember Last Window');

    act(() => {
      startupBtn.click();
    });

    const maxItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')].find(
      (el) => el.textContent?.includes('Always Start Maximized'),
    )!;
    expect(maxItem).toBeTruthy();

    act(() => {
      maxItem.click();
    });

    expect(useUi.getState().windowStartupMode).toBe('maximized');
    expect(localStorage.getItem('bitchord:window-startup-mode')).toBe('maximized');
    expect(spy).toHaveBeenCalledWith('maximized');
  });
});
