import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Camera,
  CameraOff,
  ImagePlus,
  KeyRound,
  LogIn,
  QrCode,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { PairingCodeBoxes, sanitizePairingCode } from '@/components/PairingCodeBoxes';
import {
  desktopApi,
  isTauriDesktop,
  type DesktopSessionMeta,
} from '@/desktop/tauriBridge';
import { useYtAuth, ytAuthQueryKey } from '@/extension/useYtAuth';
import { decodePairingQrFromFile, scanVideoFrameForPairingQr } from '@/lib/qrDecode';
import { queryClient } from '@/lib/queryClient';
import { useUi } from '@/state/ui';

type SignInTab = 'code' | 'qr';

const PREVIEW_HASH = '#preview-quick-signin';

export interface QuickSignInModalProps {
  /** Overrides desktop detection for unit tests and browser previews. */
  forceDesktop?: boolean;
  /** Optional initial session metadata for isolated component tests. */
  initialSessionMeta?: DesktopSessionMeta | null;
}

export function QuickSignInModal({
  forceDesktop = false,
  initialSessionMeta = null,
}: QuickSignInModalProps = {}) {
  const open = useUi((s) => s.quickSignInOpen);
  const setOpen = useUi((s) => s.setQuickSignInOpen);
  const remindedThisRun = useUi((s) => s.quickSignInRemindedThisRun);
  const mandatoryUpdateLocked = useUi((s) => s.mandatoryUpdateLocked);

  const yt = useYtAuth();
  const [previewMode, setPreviewMode] = useState(
    () => typeof window !== 'undefined' && window.location.hash === PREVIEW_HASH,
  );
  const autoPromptCheckedRef = useRef(false);

  const realDesktop = isTauriDesktop();
  const desktop = forceDesktop || realDesktop || previewMode;

  useEffect(() => {
    const syncPreviewHash = () => {
      const active = window.location.hash === PREVIEW_HASH;
      setPreviewMode(active);
      if (active) setOpen(true);
    };
    syncPreviewHash();
    window.addEventListener('hashchange', syncPreviewHash);
    return () => window.removeEventListener('hashchange', syncPreviewHash);
  }, [setOpen]);

  useEffect(() => {
    if (!realDesktop || previewMode) return;
    let active = true;
    let unlisten: (() => void) | undefined;

    void desktopApi
      .onSessionMetaChanged(() => {
        if (!active) return;
        void queryClient.invalidateQueries({ queryKey: ['desktop', 'session-meta'] });
        void queryClient.invalidateQueries({ queryKey: ytAuthQueryKey });
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [realDesktop, previewMode]);

  const sessionMetaQuery = useQuery({
    queryKey: ['desktop', 'session-meta'],
    queryFn: () => desktopApi.authGetSessionMeta(),
    enabled: realDesktop && !previewMode,
    initialData: initialSessionMeta ?? undefined,
    staleTime: 10_000,
  });

  useEffect(() => {
    if (!desktop || previewMode) return;
    if (autoPromptCheckedRef.current) return;
    if (remindedThisRun || mandatoryUpdateLocked) return;

    const meta = initialSessionMeta ?? sessionMetaQuery.data;
    if (!meta) return;

    const isSignedOut =
      (yt.state === 'ready' && !yt.auth.signedIn) ||
      (!realDesktop && yt.state === 'unavailable' && meta.persistence === 'signed_out');

    if (yt.state === 'checking') return;

    autoPromptCheckedRef.current = true;
    if (isSignedOut && !meta.skipSignInPrompt) {
      setOpen(true);
    }
  }, [
    desktop,
    previewMode,
    realDesktop,
    remindedThisRun,
    mandatoryUpdateLocked,
    initialSessionMeta,
    sessionMetaQuery.data,
    yt,
    setOpen,
  ]);

  if (!desktop || mandatoryUpdateLocked) return null;
  if (!open && !previewMode) return null;

  return (
    <QuickSignInModalContent
      previewMode={previewMode}
      onExitPreview={() => setPreviewMode(false)}
    />
  );
}

interface QuickSignInModalContentProps {
  previewMode: boolean;
  onExitPreview: () => void;
}

function QuickSignInModalContent({
  previewMode,
  onExitPreview,
}: QuickSignInModalContentProps) {
  const qc = useQueryClient();
  const setOpen = useUi((s) => s.setQuickSignInOpen);
  const remindLater = useUi((s) => s.remindQuickSignInLater);

  const [tab, setTab] = useState<SignInTab>('code');
  const [keepSignedIn, setKeepSignedIn] = useState(false);

  const [codeInput, setCodeInput] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [googleOpening, setGoogleOpening] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);

  const closeRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const stopCamera = useCallback(() => {
    const stream = streamRef.current;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
    setCameraStarting(false);
  }, []);

  const dismissRemindLater = useCallback(() => {
    stopCamera();
    if (previewMode) {
      if (window.location.hash === PREVIEW_HASH) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
      onExitPreview();
    }
    remindLater();
  }, [previewMode, onExitPreview, remindLater, stopCamera]);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        dismissRemindLater();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      stopCamera();
    };
  }, [dismissRemindLater, stopCamera]);

  const submitQrUri = useCallback(
    async (qrUri: string) => {
      stopCamera();
      setActionError(null);
      if (previewMode) {
        setActionError('Preview mode: run inside BitChord Desktop to complete QR pairing.');
        return;
      }
      setSigningIn(true);
      try {
        const result = await desktopApi.authSignInWithQr(qrUri, keepSignedIn);
        qc.setQueryData(ytAuthQueryKey, result.auth);
        void qc.invalidateQueries({ queryKey: ytAuthQueryKey });
        void qc.invalidateQueries({ queryKey: ['desktop', 'session-meta'] });
        setOpen(false);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Could not sign in with that QR code.');
      } finally {
        setSigningIn(false);
      }
    },
    [keepSignedIn, previewMode, qc, setOpen, stopCamera],
  );

  // Attach MediaStream to <video> and poll frames for a BitChord QR code while camera is active.
  useEffect(() => {
    if (!cameraActive || tab !== 'qr') return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (video && stream && video.srcObject !== stream) {
      video.srcObject = stream;
      void video.play().catch(() => {});
    }

    let cancelled = false;
    const interval = window.setInterval(() => {
      if (cancelled || !videoRef.current) return;
      const decoded = scanVideoFrameForPairingQr(videoRef.current);
      if (decoded) {
        cancelled = true;
        void submitQrUri(decoded);
      }
    }, 180);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [cameraActive, tab, submitQrUri]);

  const handleTabChange = (nextTab: SignInTab) => {
    if (nextTab !== 'qr') stopCamera();
    setActionError(null);
    setTab(nextTab);
  };

  const startCamera = async () => {
    setActionError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setActionError('Camera access is unavailable here. Choose a QR screenshot image instead.');
      return;
    }
    setCameraStarting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);
    } catch {
      stopCamera();
      setActionError('Could not open camera. Check permission or choose a QR image instead.');
    } finally {
      setCameraStarting(false);
    }
  };

  const handleQrFile = async (file: Blob | undefined | null) => {
    if (!file) return;
    setActionError(null);
    try {
      const qrUri = await decodePairingQrFromFile(file);
      await submitQrUri(qrUri);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to read QR code from that image.');
    }
  };

  const handleQrPaste = (ev: ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(ev.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.type.startsWith('image/'));
    if (imageItem) {
      ev.preventDefault();
      void handleQrFile(imageItem.getAsFile());
      return;
    }
    const text = ev.clipboardData?.getData('text')?.trim() ?? '';
    if (text.toLowerCase().startsWith('bitchord://pair')) {
      ev.preventDefault();
      void submitQrUri(text);
    }
  };

  const handleSignInWithCode = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setActionError(null);
    const compact = sanitizePairingCode(codeInput);
    if (compact.length < 6) {
      setActionError('Enter all 6 characters shown on your signed-in device.');
      return;
    }
    if (previewMode) {
      setActionError('Preview mode: run inside BitChord Desktop to pair with another device.');
      return;
    }
    setSigningIn(true);
    try {
      const result = await desktopApi.authSignInWithCode(codeInput, keepSignedIn);
      qc.setQueryData(ytAuthQueryKey, result.auth);
      void qc.invalidateQueries({ queryKey: ytAuthQueryKey });
      void qc.invalidateQueries({ queryKey: ['desktop', 'session-meta'] });
      setOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not sign in with that 6-digit code.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleGoogleSignIn = async () => {
    stopCamera();
    setActionError(null);
    if (previewMode) {
      setActionError('Preview mode: Google Sign-In opens a desktop window in the installed app.');
      return;
    }
    setGoogleOpening(true);
    try {
      await desktopApi.openYtSignIn(keepSignedIn);
      setOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to open Google sign-in window.');
    } finally {
      setGoogleOpening(false);
    }
  };

  const handleContinueWithoutSigningIn = async () => {
    stopCamera();
    setActionError(null);
    try {
      if (!previewMode) {
        const nextMeta = await desktopApi.authSetSkipSignInPrompt(true);
        qc.setQueryData(['desktop', 'session-meta'], nextMeta);
      }
      if (previewMode) {
        if (window.location.hash === PREVIEW_HASH) {
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
        }
        onExitPreview();
      }
      setOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to save sign-in preference.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-[calc(var(--z-modal)+2)] flex items-end justify-center bg-black/45 p-4 backdrop-blur-xs animate-fade sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="quick-signin-title"
      aria-describedby="quick-signin-subtitle"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) dismissRemindLater();
      }}
    >
      <div
        className="flex max-h-[min(94vh,820px)] w-[min(460px,95vw)] flex-col overflow-hidden rounded-[22px] border border-(--labelDivider) bg-(--systemStandardThickMaterialSover) text-primary shadow-[0_24px_64px_rgba(0,0,0,0.48)] animate-zoom"
        style={{ backdropFilter: 'saturate(200%) blur(26px)' }}
        onClick={(ev) => ev.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-(--labelDivider) px-5 pt-3.5 pb-3">
          <div className="min-w-0">
            <h2 id="quick-signin-title" className="type-[700_18px/22px] text-primary">
              Sign in to BitChord
            </h2>
            <p id="quick-signin-subtitle" className="mt-0.5 type-footnote text-secondary">
              Use a 6-character code or QR code from another BitChord device, or Google.
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={dismissRemindLater}
            aria-label="Close sign-in dialog"
            className="grid min-h-[44px] min-w-[44px] flex-none place-items-center rounded-full text-secondary transition-colors hover:bg-quinary hover:text-primary"
          >
            <X size={18} strokeWidth={2.2} aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-5 py-3">
          {/* Method Switcher: 6-Digit Code vs Scan QR */}
          <div
            role="tablist"
            aria-label="Sign-in methods"
            className="grid grid-cols-2 gap-1 rounded-[12px] border border-(--labelDivider) bg-quinary p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'code'}
              onClick={() => handleTabChange('code')}
              className={`flex min-h-[44px] items-center justify-center gap-2 rounded-[9px] px-3 text-[13px] font-semibold transition-all ${
                tab === 'code'
                  ? 'bg-page text-primary shadow-xs'
                  : 'text-secondary hover:text-primary'
              }`}
            >
              <KeyRound size={16} aria-hidden="true" />
              <span>6-Digit Code</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'qr'}
              onClick={() => handleTabChange('qr')}
              className={`flex min-h-[44px] items-center justify-center gap-2 rounded-[9px] px-3 text-[13px] font-semibold transition-all ${
                tab === 'qr'
                  ? 'bg-page text-primary shadow-xs'
                  : 'text-secondary hover:text-primary'
              }`}
            >
              <QrCode size={16} aria-hidden="true" />
              <span>Scan QR</span>
            </button>
          </div>

          {tab === 'code' ? (
            <form
              role="tabpanel"
              aria-label="6-digit pairing code sign-in"
              onSubmit={(ev) => void handleSignInWithCode(ev)}
              className="space-y-4 rounded-[16px] border border-(--labelDivider) bg-quinary/60 p-4 text-center"
            >
              <div className="space-y-1">
                <p className="type-callout-emphasized text-primary">
                  Enter code from your other device
                </p>
                <p className="type-caption-1 text-secondary">
                  Open Settings &gt; Accounts &gt; Show QR &amp; Code on a signed-in BitChord device on the same Wi-Fi.
                </p>
              </div>

              <div className="flex justify-center">
                <PairingCodeBoxes
                  groupId="signin-code-input"
                  value={codeInput}
                  disabled={signingIn}
                  ariaLabel="6-character pairing code"
                  onChange={(nextCode) => {
                    setCodeInput(nextCode);
                    setActionError(null);
                  }}
                />
              </div>

              <button
                type="submit"
                disabled={signingIn}
                className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-pill bg-key-bg px-4 text-[14px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                <LogIn size={16} aria-hidden="true" />
                <span>{signingIn ? 'Connecting on Wi-Fi...' : 'Sign In with Code'}</span>
              </button>
            </form>
          ) : (
            <div
              role="tabpanel"
              aria-label="Scan QR code sign-in"
              onPaste={handleQrPaste}
              className="space-y-3 rounded-[16px] border border-(--labelDivider) bg-quinary/60 p-4 text-center"
            >
              <div className="space-y-1">
                <p className="type-callout-emphasized text-primary">
                  Scan QR code from your signed-in device
                </p>
                <p className="type-caption-1 text-secondary">
                  Use your PC camera or choose a QR image screenshot while on the same Wi-Fi.
                </p>
              </div>

              {cameraActive ? (
                <div className="relative mx-auto aspect-video max-h-[190px] w-full overflow-hidden rounded-[12px] border border-(--searchBarBorderColor) bg-black">
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    className="h-full w-full object-cover"
                  />
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 grid place-items-center"
                  >
                    <div className="size-28 rounded-[14px] border-2 border-white/70" />
                  </div>
                </div>
              ) : (
                <div className="flex min-h-[120px] flex-col items-center justify-center rounded-[12px] border border-dashed border-(--searchBarBorderColor) bg-page/60 px-4 py-4">
                  <QrCode size={28} className="text-secondary" aria-hidden="true" />
                  <p className="mt-2 type-caption-1 text-secondary">
                    Start camera to scan live, or select or paste a QR image screenshot.
                  </p>
                </div>
              )}

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="sr-only"
                aria-label="Upload QR code image"
                onChange={(ev) => {
                  const file = ev.target.files?.[0];
                  ev.target.value = '';
                  void handleQrFile(file);
                }}
              />

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  disabled={signingIn || cameraStarting}
                  onClick={() => (cameraActive ? stopCamera() : void startCamera())}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-pill border border-(--labelDivider) bg-page px-3.5 text-[13px] font-semibold text-primary transition-colors hover:bg-quaternary disabled:opacity-60"
                >
                  {cameraActive ? (
                    <>
                      <CameraOff size={15} aria-hidden="true" />
                      <span>Stop Camera</span>
                    </>
                  ) : (
                    <>
                      <Camera size={15} aria-hidden="true" />
                      <span>{cameraStarting ? 'Opening Camera...' : 'Use Camera'}</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  disabled={signingIn}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-pill border border-(--labelDivider) bg-page px-3.5 text-[13px] font-semibold text-primary transition-colors hover:bg-quaternary disabled:opacity-60"
                >
                  <ImagePlus size={15} aria-hidden="true" />
                  <span>Choose QR Image</span>
                </button>
              </div>
            </div>
          )}

          {actionError && (
            <p role="alert" className="px-1 type-footnote text-red">
              {actionError}
            </p>
          )}

          <button
            type="button"
            disabled={googleOpening || signingIn}
            onClick={() => void handleGoogleSignIn()}
            className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-pill border border-(--labelDivider) bg-quaternary px-4 text-[14px] font-semibold text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-60"
          >
            <LogIn size={16} aria-hidden="true" />
            <span>{googleOpening ? 'Opening Google Sign-In...' : 'Sign in with Google'}</span>
          </button>

          <label className="flex min-h-[44px] cursor-pointer items-start gap-3 rounded-[12px] border border-(--labelDivider) bg-quinary/50 px-3.5 py-2.5 text-left transition-colors hover:bg-quinary">
            <input
              type="checkbox"
              checked={keepSignedIn}
              onChange={(ev) => setKeepSignedIn(ev.target.checked)}
              className="mt-0.5 size-4 flex-none cursor-pointer accent-key"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-semibold text-primary">
                Keep me signed in
              </span>
              <span className="block type-caption-1 text-secondary">
                {keepSignedIn
                  ? 'Saved encrypted on this PC across app restarts.'
                  : 'Held in memory only and cleared when you close BitChord.'}
              </span>
            </span>
          </label>
        </div>

        {/* Bottom dismissal bar: Remind me later vs Continue without signing in */}
        <div className="grid grid-cols-1 border-t border-(--labelDivider) sm:grid-cols-2">
          <button
            type="button"
            onClick={dismissRemindLater}
            className="flex min-h-[44px] w-full items-center justify-center px-4 text-[14px] font-medium text-primary transition-colors hover:bg-primary/8"
          >
            Remind me later
          </button>
          <button
            type="button"
            onClick={() => void handleContinueWithoutSigningIn()}
            className="flex min-h-[44px] w-full items-center justify-center border-t border-(--labelDivider) px-4 text-[14px] font-normal text-secondary transition-colors hover:bg-primary/8 hover:text-primary sm:border-t-0 sm:border-l"
          >
            Continue without signing in
          </button>
        </div>
      </div>
    </div>
  );
}
