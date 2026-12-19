import { create } from 'zustand';
import { desktopApi, isTauriDesktop, type WindowStartupMode } from '@/desktop/tauriBridge';

export type SidePanel = 'up-next' | 'lyrics' | null;
export type ThemePreference = 'system' | 'light' | 'dark';
export type BackgroundStyle = 'gradient' | 'sidebar';
export type QuickSignInInitialView = 'signin' | 'register' | 'reset';

export interface PortableUiSettings {
  theme: ThemePreference;
  backgroundStyle: BackgroundStyle;
  sidebarCompact: boolean;
  windowStartupMode: WindowStartupMode;
  minimizeToTray: boolean;
  guitarChordsEnabled?: boolean;
}

interface UiState {
  sidePanel: SidePanel;
  toggleSidePanel: (panel: Exclude<SidePanel, null>) => void;
  closeSidePanel: () => void;
  fullScreen: boolean;
  setFullScreen: (open: boolean) => void;
  fullScreenSearchOpen: boolean;
  setFullScreenSearchOpen: (open: boolean) => void;
  audioOutputOpen: boolean;
  setAudioOutputOpen: (open: boolean) => void;
  audioPipelineOpen: boolean;
  setAudioPipelineOpen: (open: boolean) => void;
  castModalOpen: boolean;
  setCastModalOpen: (open: boolean) => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
  quickSignInOpen: boolean;
  setQuickSignInOpen: (open: boolean) => void;
  quickSignInInitialView: QuickSignInInitialView;
  openQuickSignIn: (view?: QuickSignInInitialView) => void;
  quickSignInRemindedThisRun: boolean;
  remindQuickSignInLater: () => void;
  pairMobileOpen: boolean;
  setPairMobileOpen: (open: boolean) => void;
  updateModalOpen: boolean;
  setUpdateModalOpen: (open: boolean) => void;
  hasPendingUpdate: boolean;
  setHasPendingUpdate: (pending: boolean) => void;
  mandatoryUpdateLocked: boolean;
  setMandatoryUpdateLocked: (locked: boolean) => void;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  sidebarCompact: boolean;
  setSidebarCompact: (compact: boolean) => void;
  toggleSidebarCompact: () => void;
  installBannerDismissed: boolean;
  dismissInstallBanner: () => void;
  theme: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
  backgroundStyle: BackgroundStyle;
  setBackgroundStyle: (style: BackgroundStyle) => void;
  minimizeToTray: boolean;
  setMinimizeToTray: (enabled: boolean) => void;
  syncMinimizeToTrayFromDesktop: (enabled: boolean) => void;
  windowStartupMode: WindowStartupMode;
  setWindowStartupMode: (mode: WindowStartupMode) => void;
  syncWindowStartupModeFromDesktop: (mode: WindowStartupMode) => void;
  guitarChordsEnabled: boolean;
  setGuitarChordsEnabled: (enabled: boolean) => void;
}

const BANNER_KEY = 'bitchord:install-banner-dismissed';
const THEME_KEY = 'bitchord:theme';
const BACKGROUND_STYLE_KEY = 'bitchord:background-style';
const TRAY_KEY = 'bitchord:minimize-to-tray';
const WINDOW_STARTUP_KEY = 'bitchord:window-startup-mode';
const SIDEBAR_COMPACT_KEY = 'bitchord:sidebar-compact';
const GUITAR_CHORDS_ENABLED_KEY = 'bitchord:guitar-chords-enabled';

function readTheme(): ThemePreference {
  const saved = localStorage.getItem(THEME_KEY);
  return saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system';
}

function readBackgroundStyle(): BackgroundStyle {
  const saved = localStorage.getItem(BACKGROUND_STYLE_KEY);
  return saved === 'sidebar' || saved === 'gradient' ? saved : 'gradient';
}

function readMinimizeToTray(): boolean {
  const saved = localStorage.getItem(TRAY_KEY);
  return saved === null ? false : saved === '1';
}

function readWindowStartupMode(): WindowStartupMode {
  const saved = localStorage.getItem(WINDOW_STARTUP_KEY);
  return saved === 'maximized' || saved === 'fullscreen' || saved === 'remember' ? saved : 'remember';
}

function readSidebarCompact(): boolean {
  return localStorage.getItem(SIDEBAR_COMPACT_KEY) === '1';
}

function readGuitarChordsEnabled(): boolean {
  return localStorage.getItem(GUITAR_CHORDS_ENABLED_KEY) === '1';
}

export const useUi = create<UiState>()((set) => ({
  sidePanel: null,
  toggleSidePanel: (panel) => set((s) => ({ sidePanel: s.sidePanel === panel ? null : panel })),
  closeSidePanel: () => set({ sidePanel: null }),
  fullScreen: false,
  setFullScreen: (fullScreen) =>
    set((s) => ({ fullScreen, fullScreenSearchOpen: fullScreen ? s.fullScreenSearchOpen : false })),
  fullScreenSearchOpen: false,
  setFullScreenSearchOpen: (fullScreenSearchOpen) => set({ fullScreenSearchOpen }),
  audioOutputOpen: false,
  setAudioOutputOpen: (audioOutputOpen) => set({ audioOutputOpen }),
  audioPipelineOpen: false,
  setAudioPipelineOpen: (audioPipelineOpen) => set({ audioPipelineOpen }),
  castModalOpen: false,
  setCastModalOpen: (castModalOpen) => set({ castModalOpen }),
  shortcutsOpen: false,
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  quickSignInOpen: false,
  setQuickSignInOpen: (quickSignInOpen) =>
    set((s) => ({
      quickSignInOpen,
      quickSignInInitialView: quickSignInOpen ? s.quickSignInInitialView : 'signin',
    })),
  quickSignInInitialView: 'signin',
  openQuickSignIn: (view = 'signin') =>
    set({ quickSignInOpen: true, quickSignInInitialView: view }),
  quickSignInRemindedThisRun: false,
  remindQuickSignInLater: () => set({ quickSignInOpen: false, quickSignInRemindedThisRun: true }),
  pairMobileOpen: false,
  setPairMobileOpen: (pairMobileOpen) => set({ pairMobileOpen }),
  updateModalOpen: false,
  setUpdateModalOpen: (updateModalOpen) => set({ updateModalOpen }),
  hasPendingUpdate: false,
  setHasPendingUpdate: (hasPendingUpdate) => set({ hasPendingUpdate }),
  mandatoryUpdateLocked: false,
  setMandatoryUpdateLocked: (mandatoryUpdateLocked) => set({ mandatoryUpdateLocked }),
  drawerOpen: false,
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  sidebarCompact: readSidebarCompact(),
  setSidebarCompact: (sidebarCompact) => {
    localStorage.setItem(SIDEBAR_COMPACT_KEY, sidebarCompact ? '1' : '0');
    set({ sidebarCompact });
  },
  toggleSidebarCompact: () =>
    set((s) => {
      const next = !s.sidebarCompact;
      localStorage.setItem(SIDEBAR_COMPACT_KEY, next ? '1' : '0');
      return { sidebarCompact: next };
    }),
  installBannerDismissed: sessionStorage.getItem(BANNER_KEY) === '1',
  dismissInstallBanner: () => {
    sessionStorage.setItem(BANNER_KEY, '1');
    set({ installBannerDismissed: true });
  },
  theme: readTheme(),
  setTheme: (theme) => {
    localStorage.setItem(THEME_KEY, theme);
    set({ theme });
  },
  backgroundStyle: readBackgroundStyle(),
  setBackgroundStyle: (backgroundStyle) => {
    localStorage.setItem(BACKGROUND_STYLE_KEY, backgroundStyle);
    set({ backgroundStyle });
  },
  minimizeToTray: readMinimizeToTray(),
  setMinimizeToTray: (enabled) => {
    localStorage.setItem(TRAY_KEY, enabled ? '1' : '0');
    set({ minimizeToTray: enabled });
    if (isTauriDesktop()) void desktopApi.setMinimizeToTray(enabled).catch(() => {});
  },
  syncMinimizeToTrayFromDesktop: (enabled) => {
    localStorage.setItem(TRAY_KEY, enabled ? '1' : '0');
    set({ minimizeToTray: enabled });
  },
  windowStartupMode: readWindowStartupMode(),
  setWindowStartupMode: (mode) => {
    localStorage.setItem(WINDOW_STARTUP_KEY, mode);
    set({ windowStartupMode: mode });
    if (isTauriDesktop()) void desktopApi.setWindowStartupMode(mode).catch(() => {});
  },
  syncWindowStartupModeFromDesktop: (mode) => {
    localStorage.setItem(WINDOW_STARTUP_KEY, mode);
    set({ windowStartupMode: mode });
  },
  guitarChordsEnabled: readGuitarChordsEnabled(),
  setGuitarChordsEnabled: (enabled) => {
    localStorage.setItem(GUITAR_CHORDS_ENABLED_KEY, enabled ? '1' : '0');
    set({ guitarChordsEnabled: enabled });
  },
}));

if (import.meta.env.DEV) Object.assign(window, { __bcUi: useUi });

export function exportPortableUiSettings(state: UiState = useUi.getState()): PortableUiSettings {
  return {
    theme: state.theme,
    backgroundStyle: state.backgroundStyle,
    sidebarCompact: state.sidebarCompact,
    windowStartupMode: state.windowStartupMode,
    minimizeToTray: state.minimizeToTray,
    guitarChordsEnabled: state.guitarChordsEnabled,
  };
}

export function applyPortableUiSettings(patch: Partial<PortableUiSettings> | null | undefined): void {
  if (!patch || typeof patch !== 'object') return;
  const store = useUi.getState();
  if (patch.theme === 'system' || patch.theme === 'light' || patch.theme === 'dark') {
    if (patch.theme !== store.theme) store.setTheme(patch.theme);
  }
  if (patch.backgroundStyle === 'gradient' || patch.backgroundStyle === 'sidebar') {
    if (patch.backgroundStyle !== store.backgroundStyle) store.setBackgroundStyle(patch.backgroundStyle);
  }
  if (typeof patch.sidebarCompact === 'boolean' && patch.sidebarCompact !== store.sidebarCompact) {
    store.setSidebarCompact(patch.sidebarCompact);
  }
  if (
    patch.windowStartupMode === 'remember' ||
    patch.windowStartupMode === 'maximized' ||
    patch.windowStartupMode === 'fullscreen'
  ) {
    if (patch.windowStartupMode !== store.windowStartupMode) {
      store.setWindowStartupMode(patch.windowStartupMode);
    }
  }
  if (typeof patch.minimizeToTray === 'boolean' && patch.minimizeToTray !== store.minimizeToTray) {
    store.setMinimizeToTray(patch.minimizeToTray);
  }
  if (
    typeof patch.guitarChordsEnabled === 'boolean' &&
    patch.guitarChordsEnabled !== store.guitarChordsEnabled
  ) {
    store.setGuitarChordsEnabled(patch.guitarChordsEnabled);
  }
}
