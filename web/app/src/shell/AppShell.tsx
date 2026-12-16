import { useEffect, useState } from 'react';
import { useBitChordCloudSync } from '@/account/cloudSync';
import { lazy, Suspense, useCallback } from 'react';
import { Outlet } from 'react-router';
import { PrefetchLink } from '@/components/PrefetchLink';
import { config } from '@/config';
import { isTauriDesktop } from '@/desktop/tauriBridge';
import { UpdateBannerAndGate } from '@/desktop/UpdateBannerAndGate';
import { useDesktopIntegrations } from '@/desktop/useDesktopIntegrations';
import { useExtension } from '@/extension/useExtension';
import { isMobileBrowser } from '@/lib/platform';
import { artworkAtPixels } from '@/lib/artwork';
import { resumeSession } from '@/party/listenTogether';
import { startPartySync } from '@/party/partySync';
import { useDiscordPresence } from '@/playback/discordPresence';
import { startHistoryReporting } from '@/playback/historyReporting';
import { startLivePresence } from '@/playback/livePresence';
import { usePlayer } from '@/state/player';
import { AlbumEditorModalHost } from '@/components/music/AlbumEditorModal';
import { useCustomAlbums } from '@/state/customAlbums';
import { useSources } from '@/state/sources';
import { useUi } from '@/state/ui';
import { AudioOutputModal } from './AudioOutputModal';
import { AudioPipelineDialog } from './AudioPipelineDialog';
import { BackButton } from './BackButton';
import { Banner, bannerButtonClass } from './Banner';
import { CastModal } from './CastModal';
import { MobileBottomChrome } from './MobileBottomChrome';
import { MobileTopBar } from './MobileTopBar';
import { PlayerBar } from './PlayerBar';
import { ShortcutsModal } from './ShortcutsModal';
import { Sidebar } from './Sidebar';
import { SidebarToggleButton } from './SidebarToggleButton';
import { DesktopPairMobileModal } from '@/desktop/DesktopPairMobileModal';
import { QuickSignInModal } from '@/desktop/QuickSignInModal';
import { SidePanel } from './SidePanel';
import { TitleBar } from './TitleBar';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

const mobile = isMobileBrowser();
const desktop = isTauriDesktop();
const FullScreenPlayer = lazy(() => import('./FullScreenPlayer').then((m) => ({ default: m.FullScreenPlayer })));

export const LAST_ROUTE_KEY = 'bitchord:last-route';

export function AppShell() {
  useBitChordCloudSync();
  useKeyboardShortcuts();
  useDiscordPresence();
  useDesktopIntegrations();
  useEffect(() => {
    void useCustomAlbums.getState().hydrate().catch(() => {});
    if (desktop) {
      void useSources.getState().loadFromBackend().catch(() => {});
    }
  }, []);
  useEffect(() => {
    resumeSession();
    return startPartySync();
  }, []);
  useEffect(() => startHistoryReporting(), []);
  // Only report live presence when running against an explicitly configured self-hosted server.
  useEffect(() => {
    if (desktop) return;
    return startLivePresence();
  }, []);

  const extension = useExtension();
  const bannerDismissed = useUi((s) => s.installBannerDismissed);
  const dismissBanner = useUi((s) => s.dismissInstallBanner);
  const fullScreen = useUi((s) => s.fullScreen);
  const sidebarCompact = useUi((s) => s.sidebarCompact);
  const backgroundStyle = useUi((s) => s.backgroundStyle);
  const ambientArtworkUrl = usePlayer((s) => s.nowPlaying?.artworkUrl ?? null);
  const sidebarAmbientSrc = ambientArtworkUrl ? artworkAtPixels(ambientArtworkUrl, 120) : null;
  const [fullScreenMounted, setFullScreenMounted] = useState(fullScreen);
  useEffect(() => {
    if (fullScreen) setFullScreenMounted(true);
  }, [fullScreen]);
  const handleFullScreenExited = useCallback(() => {
    if (!useUi.getState().fullScreen) setFullScreenMounted(false);
  }, []);

  let banner = null;
  if (!desktop && mobile) {
    banner = (
      <Banner
        title="BitChord is better in the app."
        detail="Phone browsers cannot run the BitChord extension. The Android app has everything."
        action={
          <a className={bannerButtonClass} href={config.androidAppUrl} target="_blank" rel="noreferrer">
            Get the App
          </a>
        }
      />
    );
  } else if (!desktop && extension.state === 'missing' && !bannerDismissed) {
    banner = (
      <Banner
        title="Play YouTube Music with the BitChord extension."
        detail="Playback, YouTube Music sign-in, Spotify and Discord need the extension. Addons and lyrics work without it."
        action={
          <PrefetchLink className={bannerButtonClass} to="/extension">
            Get the Extension
          </PrefetchLink>
        }
        onDismiss={dismissBanner}
      />
    );
  }

  return (
    <div className="relative isolate flex h-full flex-col">
      <div
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        data-sidebar-compact={sidebarCompact || undefined}
        data-background-style={backgroundStyle}
      >
        {/* Continuous full-bleed backdrop avoids seams around the floating glass sidebar over Mica. */}
        <div
          aria-hidden="true"
          data-page-backdrop="true"
          className="pointer-events-none absolute inset-0 -z-2 bg-(--scrollablePageBG)"
        />
        {sidebarAmbientSrc ? (
          <div
            aria-hidden="true"
            data-sidebar-ambient="true"
            className={
              backgroundStyle === 'gradient'
                ? 'pointer-events-none absolute inset-0 -z-1 overflow-hidden transition-opacity duration-(--duration-panel) ease-panel'
                : 'pointer-events-none absolute inset-y-0 left-0 -z-1 w-[calc(var(--web-navigation-width)+96px)] overflow-hidden opacity-32 [mask-image:linear-gradient(to_right,black_38%,transparent)] max-sm:hidden sm:transition-[width,opacity] sm:duration-(--duration-panel) sm:ease-panel'
            }
          >
            <img
              src={sidebarAmbientSrc}
              alt=""
              width={120}
              height={120}
              referrerPolicy="no-referrer"
              style={
                backgroundStyle === 'gradient'
                  ? {
                      opacity: 'var(--backgroundGradientArtworkOpacity)',
                      filter: 'var(--backgroundGradientImgFilter)',
                    }
                  : undefined
              }
              className={
                backgroundStyle === 'gradient'
                  ? 'size-full scale-125 object-cover [mask-image:radial-gradient(ellipse_125%_105%_at_12%_20%,black_18%,rgb(0_0_0/0.72)_54%,rgb(0_0_0/0.18)_100%)]'
                  : 'size-full scale-125 object-cover blur-[52px] saturate-150'
              }
            />
            {backgroundStyle === 'gradient' && (
              <div
                className="absolute inset-0"
                style={{ backgroundImage: 'var(--backgroundGradientScrim)' }}
              />
            )}
          </div>
        ) : (
          backgroundStyle === 'gradient' && (
            <div
              aria-hidden="true"
              data-background-gradient-fallback="true"
              className="pointer-events-none absolute inset-0 -z-1"
              style={{ backgroundImage: 'var(--backgroundGradientFallback)' }}
            />
          )
        )}
        {desktop && <div className="h-9 flex-none" aria-hidden="true" />}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <MobileTopBar />
          <main
            id="scrollable-page"
            className="absolute inset-0 overflow-x-hidden overflow-y-auto pl-(--web-navigation-width) [scrollbar-gutter:stable] data-tint:bg-(--page-tint) data-tint:transition-[background-color] data-tint:duration-300 data-tint:ease-in sm:transition-[padding-left] sm:duration-(--duration-panel) sm:ease-panel max-sm:pt-(--mobile-top-bar-height) max-sm:pl-0"
          >
            <div className="min-h-full pb-[calc(var(--player-pill-height)+var(--player-bottom-offset)+40px)] max-sm:pb-[156px]">
              <Outlet />
            </div>
          </main>
          <PlayerBar />
          <MobileBottomChrome />
          <SidePanel />
        </div>
        <Sidebar />
        {!desktop && (
          <div className="pointer-events-none absolute top-3 left-2.5 z-[calc(var(--z-web-chrome)+1)] hidden items-center gap-1 sm:flex">
            <div className="flex w-[52px] items-center justify-center">
              <SidebarToggleButton className="pointer-events-auto grid size-8 place-items-center rounded-nav text-secondary transition-colors hover:bg-primary/[0.08] hover:text-primary" />
            </div>
            <BackButton
              hideWhenDisabled
              iconSize={17}
              className="pointer-events-auto grid size-8 place-items-center rounded-nav text-secondary transition-colors enabled:hover:bg-primary/[0.08] enabled:hover:text-primary"
            />
          </div>
        )}
        <TitleBar />
      </div>
      {banner}
      {fullScreenMounted && (
        <Suspense fallback={null}>
          <FullScreenPlayer exiting={!fullScreen} onExited={handleFullScreenExited} />
        </Suspense>
      )}
      <AudioOutputModal />
      <AudioPipelineDialog />
      <CastModal />
      <ShortcutsModal />
      <AlbumEditorModalHost />
      <QuickSignInModal />
      <DesktopPairMobileModal />
      <UpdateBannerAndGate />
    </div>
  );
}
