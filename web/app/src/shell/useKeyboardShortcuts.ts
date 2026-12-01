import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  isEscBackRoute,
  performBackNavigation,
  useNavigationHistorySync,
} from '@/lib/navigationHistory';
import { getPlayhead, usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { findMusicSearchInput, focusAndSelectInput, isSearchFocusShortcut } from './searchShortcut';

const TEXT_INPUT_TYPES = new Set([
  'text',
  'search',
  'url',
  'email',
  'password',
  'tel',
  'number',
]);

function isContentEditableElement(element: Element): boolean {
  if ((element as HTMLElement).isContentEditable) return true;
  const host = element.closest('[contenteditable]');
  if (!host) return false;
  return host.getAttribute('contenteditable') !== 'false';
}

/** Text fields consume Space and typing keys directly without triggering player shortcuts. */
function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (isContentEditableElement(target) || target.tagName === 'TEXTAREA') return true;
  if (target.tagName !== 'INPUT') return false;
  const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
  return TEXT_INPUT_TYPES.has(type);
}

function isNonSpaceTypingTarget(target: EventTarget | null): boolean {
  return isTextEntryTarget(target) || (target instanceof Element && target.tagName === 'SELECT');
}

function asStandaloneCheckbox(target: EventTarget | null): HTMLInputElement | null {
  if (!(target instanceof Element) || target.tagName !== 'INPUT') return null;
  const input = target as HTMLInputElement;
  if (input.type !== 'checkbox' || input.disabled || input.readOnly || input.form) return null;
  return input;
}

function targetClosest(target: EventTarget | null, selector: string): Element | null {
  return target instanceof Element ? target.closest(selector) : null;
}

const ARROW_CONTROL_SELECTOR =
  'button, a, input[type="range"], select, [role="slider"], [role="radiogroup"], [role="menu"], [role="listbox"]';

function hasBlockingOverlayOpen(): boolean {
  if (useUi.getState().fullScreenSearchOpen) return true;
  return Boolean(
    document.querySelector('[role="dialog"]:not([data-full-screen]), [role="menu"], [role="alertdialog"]'),
  );
}

function isArrowControlFocused(target: EventTarget | null): boolean {
  return Boolean(targetClosest(target, ARROW_CONTROL_SELECTOR) || targetClosest(document.activeElement, ARROW_CONTROL_SELECTOR));
}

function attemptFocusMusicSearch() {
  const started = performance.now();
  const attempt = () => {
    const mounted = findMusicSearchInput();
    if (mounted) focusAndSelectInput(mounted);
    else if (performance.now() - started < 3000) setTimeout(attempt, 50);
  };
  attempt();
}

function focusSearch(navigate: ReturnType<typeof useNavigate>) {
  const ui = useUi.getState();
  if (ui.fullScreen) {
    if (!ui.fullScreenSearchOpen) ui.setFullScreenSearchOpen(true);
    attemptFocusMusicSearch();
    return;
  }
  const field = findMusicSearchInput();
  if (field) return focusAndSelectInput(field);
  navigate('/search');
  // The search page is lazy: focus its field once it has rendered (for up to 3 s).
  attemptFocusMusicSearch();
}

/**
 * Global keyboard shortcuts for playback, navigation, and modal controls.
 */
export function useKeyboardShortcuts() {
  useNavigationHistorySync();
  const navigate = useNavigate();
  const location = useLocation();
  const locationRef = useRef(location);
  const lastNonLyricsRef = useRef('/home');
  locationRef.current = location;
  if (location.pathname !== '/lyrics') {
    lastNonLyricsRef.current = `${location.pathname}${location.search}${location.hash}`;
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.isComposing) return;
      const ui = useUi.getState();
      const player = usePlayer.getState();
      const command = event.metaKey || event.ctrlKey;
      const mandatoryLocked = Boolean(
        ui.mandatoryUpdateLocked || document.querySelector('[data-mandatory-update="true"]'),
      );
      const runDiscrete = (action: () => void) => {
        event.preventDefault();
        if (!event.repeat) action();
      };

      // Space is strictly for music Play/Pause outside text fields so focused controls never trigger like Enter.
      if (event.key === ' ' && !command) {
        if (isTextEntryTarget(event.target) || isTextEntryTarget(document.activeElement)) return;
        event.preventDefault();
        if (mandatoryLocked || hasBlockingOverlayOpen()) return;
        if (!event.repeat) player.togglePlay();
        return;
      }

      if (mandatoryLocked) return;

      if (isSearchFocusShortcut(event)) {
        runDiscrete(() => focusSearch(navigate));
        return;
      }
      if (command && !event.shiftKey && (event.key === 'b' || event.key === 'B')) {
        if (event.target instanceof Element && isContentEditableElement(event.target)) return;
        runDiscrete(() => ui.toggleSidebarCompact());
        return;
      }

      // Keep standalone switches (checkboxes outside forms) keyboard-toggleable via Enter when Space is Play/Pause.
      if (event.key === 'Enter' && !command) {
        const enterTarget = event.target instanceof Element ? event.target : document.activeElement;
        const checkbox = asStandaloneCheckbox(enterTarget);
        if (checkbox) {
          event.preventDefault();
          if (!event.repeat) checkbox.click();
          return;
        }
      }

      if (isNonSpaceTypingTarget(event.target) || isNonSpaceTypingTarget(document.activeElement)) return;

      if (event.key === '?' && !command) {
        runDiscrete(() => ui.setShortcutsOpen(!ui.shortcutsOpen));
        return;
      }

      if (event.key === 'Escape') {
        if (event.repeat) return;
        if (ui.shortcutsOpen) {
          event.preventDefault();
          ui.setShortcutsOpen(false);
          return;
        }
        // A menu, listbox dropdown, or dialog over the player closes first, on its own.
        if (
          targetClosest(
            event.target,
            '[role="menu"], [role="listbox"], [role="dialog"]:not([data-full-screen]), [role="alertdialog"]',
          )
        ) {
          return;
        }
        if (ui.fullScreen && ui.fullScreenSearchOpen) {
          event.preventDefault();
          ui.setFullScreenSearchOpen(false);
          return;
        }
        if (ui.fullScreen) {
          ui.setFullScreen(false);
          return;
        }
        if (ui.sidePanel) {
          ui.closeSidePanel();
          return;
        }
        if (
          ui.audioOutputOpen ||
          ui.audioPipelineOpen ||
          ui.castModalOpen ||
          ui.quickSignInOpen ||
          ui.updateModalOpen ||
          ui.drawerOpen ||
          document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')
        ) {
          return;
        }
        if (isEscBackRoute(locationRef.current.pathname)) {
          if (performBackNavigation(navigate, locationRef.current, 'escape')) {
            event.preventDefault();
          }
        }
        return;
      }

      if (command) {
        switch (event.key) {
          case 'ArrowRight':
            event.preventDefault();
            return player.next();
          case 'ArrowLeft':
            event.preventDefault();
            return player.previous();
          case 'ArrowUp':
            event.preventDefault();
            return player.setVolume(player.volume + 0.1);
          case 'ArrowDown':
            event.preventDefault();
            return player.setVolume(player.volume - 0.1);
        }
        return;
      }

      if (hasBlockingOverlayOpen()) return;

      switch (event.key) {
        case '/':
          runDiscrete(() => focusSearch(navigate));
          return;
        case 'f':
        case 'F':
          if (!ui.fullScreen && !player.nowPlaying) return;
          runDiscrete(() => ui.setFullScreen(!ui.fullScreen));
          return;
        case 'm':
        case 'M':
          runDiscrete(() => player.toggleMute());
          return;
        case 's':
        case 'S':
          runDiscrete(() => player.toggleShuffle());
          return;
        case 'r':
        case 'R':
          runDiscrete(() => player.cycleRepeat());
          return;
        case 'q':
        case 'Q':
          runDiscrete(() => {
            if (ui.fullScreen) ui.setFullScreen(false);
            ui.toggleSidePanel('up-next');
          });
          return;
        case 'l':
        case 'L':
          runDiscrete(() => {
            if (ui.fullScreen) ui.setFullScreen(false);
            void navigate(locationRef.current.pathname === '/lyrics' ? lastNonLyricsRef.current : '/lyrics');
          });
          return;
        case 'o':
        case 'O':
          runDiscrete(() => ui.setAudioOutputOpen(!ui.audioOutputOpen));
          return;
        case 'p':
        case 'P':
          runDiscrete(() => ui.setAudioPipelineOpen(!ui.audioPipelineOpen));
          return;
        case 'ArrowLeft': {
          if (isArrowControlFocused(event.target)) return;
          const pos = getPlayhead()?.sec ?? 0;
          event.preventDefault();
          player.seek(Math.max(0, pos - 5));
          return;
        }
        case 'ArrowRight': {
          if (isArrowControlFocused(event.target)) return;
          const pos = getPlayhead()?.sec ?? 0;
          const maxSec = player.nowPlaying?.durationSec ?? pos + 5;
          event.preventDefault();
          player.seek(maxSec > 0 ? Math.min(maxSec, pos + 5) : pos + 5);
          return;
        }
        case 'ArrowUp':
          if (isArrowControlFocused(event.target)) return;
          event.preventDefault();
          player.setVolume(Math.min(1, Number((player.volume + 0.05).toFixed(2))));
          return;
        case 'ArrowDown':
          if (isArrowControlFocused(event.target)) return;
          event.preventDefault();
          player.setVolume(Math.max(0, Number((player.volume - 0.05).toFixed(2))));
          return;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);
}
