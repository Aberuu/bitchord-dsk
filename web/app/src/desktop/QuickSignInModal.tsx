import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Camera,
  CameraOff,
  Check,
  Eye,
  EyeOff,
  ImagePlus,
  KeyRound,
  LogIn,
  Mail,
  QrCode,
  UserRound,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { SiYoutubemusic } from 'react-icons/si';
import { useBitChordAccount } from '@/account/accountStore';
import { syncBitChordCloud } from '@/account/cloudSync';
import { useYtLinkStore } from '@/account/ytLinkSync';
import {
  isValidEmailFormat,
  isValidUsernameFormat,
  MIN_PASSWORD_LEN,
} from '@/account/supabaseClient';
import { PairingCodeBoxes, sanitizePairingCode } from '@/components/PairingCodeBoxes';
import {
  desktopApi,
  isTauriDesktop,
  type DesktopSessionMeta,
} from '@/desktop/tauriBridge';
import { useYtAuth, ytAuthQueryKey } from '@/extension/useYtAuth';
import { decodePairingQrFromFile, scanVideoFrameForPairingQr } from '@/lib/qrDecode';
import { queryClient } from '@/lib/queryClient';
import { useUi, type QuickSignInInitialView } from '@/state/ui';

type SignInTab = 'account' | 'code' | 'qr';
type AccountSubView = QuickSignInInitialView;
type ModalAccountView = AccountSubView | 'connect-yt';

const PREVIEW_HASH = '#preview-quick-signin';

const FIELD_INPUT_CLASS =
  'min-h-[44px] w-full rounded-[11px] border border-(--labelDivider) bg-page px-3.5 text-[14px] text-primary placeholder:text-tertiary transition-colors focus:border-(--systemSecondary) focus:outline-none disabled:opacity-60';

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
  const initialView = useUi((s) => s.quickSignInInitialView);
  const remindedThisRun = useUi((s) => s.quickSignInRemindedThisRun);
  const mandatoryUpdateLocked = useUi((s) => s.mandatoryUpdateLocked);
  const bitchordStatus = useBitChordAccount((s) => s.status);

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
    if (bitchordStatus === 'loading') return;

    // Users signed in with a BitChord Account do not need Google/YouTube sign-in on startup.
    if (bitchordStatus === 'signed_in') {
      autoPromptCheckedRef.current = true;
      return;
    }

    const meta = initialSessionMeta ?? sessionMetaQuery.data;
    if (!meta) return;

    const ytSignedOut =
      (yt.state === 'ready' && !yt.auth.signedIn) ||
      (!realDesktop && yt.state === 'unavailable' && meta.persistence === 'signed_out');

    if (yt.state === 'checking') return;

    autoPromptCheckedRef.current = true;
    if (ytSignedOut && !meta.skipSignInPrompt) {
      setOpen(true);
    }
  }, [
    desktop,
    previewMode,
    realDesktop,
    remindedThisRun,
    mandatoryUpdateLocked,
    bitchordStatus,
    initialSessionMeta,
    sessionMetaQuery.data,
    yt,
    setOpen,
  ]);

  if (mandatoryUpdateLocked) return null;
  if (!open && !previewMode) return null;

  return (
    <QuickSignInModalContent
      desktop={desktop}
      previewMode={previewMode}
      initialAccountView={initialView}
      onExitPreview={() => setPreviewMode(false)}
    />
  );
}

interface QuickSignInModalContentProps {
  desktop: boolean;
  previewMode: boolean;
  initialAccountView: AccountSubView;
  onExitPreview: () => void;
}

function PasswordInput({
  id,
  value,
  onChange,
  placeholder,
  autoComplete,
  disabled,
  showPassword,
  onToggleShow,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  autoComplete: string;
  disabled: boolean;
  showPassword: boolean;
  onToggleShow: () => void;
}) {
  return (
    <div className="relative flex items-center">
      <input
        id={id}
        type={showPassword ? 'text' : 'password'}
        value={value}
        onChange={(ev) => onChange(ev.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        disabled={disabled}
        className={`${FIELD_INPUT_CLASS} pr-11`}
      />
      <button
        type="button"
        onClick={onToggleShow}
        aria-label={showPassword ? 'Hide password' : 'Show password'}
        className="absolute right-0 grid min-h-[44px] min-w-[44px] place-items-center rounded-[11px] text-secondary transition-colors hover:text-primary"
      >
        {showPassword ? (
          <EyeOff size={16} aria-hidden="true" />
        ) : (
          <Eye size={16} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

function QuickSignInModalContent({
  desktop,
  previewMode,
  initialAccountView,
  onExitPreview,
}: QuickSignInModalContentProps) {
  const qc = useQueryClient();
  const setOpen = useUi((s) => s.setQuickSignInOpen);
  const remindLater = useUi((s) => s.remindQuickSignInLater);

  const checkUsername = useBitChordAccount((s) => s.checkUsername);
  const registerAccount = useBitChordAccount((s) => s.register);
  const loginAccount = useBitChordAccount((s) => s.login);
  const requestReset = useBitChordAccount((s) => s.requestPasswordReset);
  const verifyReset = useBitChordAccount((s) => s.verifyPasswordReset);
  const signedInUsername = useBitChordAccount((s) => s.session?.username ?? '');

  const [tab, setTab] = useState<SignInTab>('account');
  const [accountView, setAccountView] = useState<ModalAccountView>(initialAccountView);
  const [keepSignedIn, setKeepSignedIn] = useState(true);

  // BitChord Account Sign-In state
  const [signInIdentifier, setSignInIdentifier] = useState('');
  const [signInPassword, setSignInPassword] = useState('');
  const [showSignInPassword, setShowSignInPassword] = useState(false);

  // BitChord Account Register state
  const [regEmail, setRegEmail] = useState('');
  const [regUsername, setRegUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPassword, setRegConfirmPassword] = useState('');
  const [showRegPassword, setShowRegPassword] = useState(false);
  const [usernameStatus, setUsernameStatus] = useState<
    'idle' | 'checking' | 'available' | 'taken' | 'invalid'
  >('idle');
  const usernameCheckSeqRef = useRef(0);

  // BitChord Account Password Reset (6-digit OTP) state
  const [resetStep, setResetStep] = useState<'request' | 'verify'>('request');
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetMaskedEmail, setResetMaskedEmail] = useState<string | null>(null);
  const [resetOtp, setResetOtp] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [resendCooldownSec, setResendCooldownSec] = useState(0);

  // LAN 6-Digit Pairing & QR state
  const [codeInput, setCodeInput] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [googleOpening, setGoogleOpening] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);

  const closeRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    setAccountView(initialAccountView);
    setTab('account');
  }, [initialAccountView]);

  useEffect(() => {
    if (resendCooldownSec <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldownSec]);

  useEffect(() => {
    if (tab !== 'account' || accountView !== 'register') return;
    const trimmed = regUsername.trim();
    if (!trimmed) {
      setUsernameStatus('idle');
      return;
    }
    if (!isValidUsernameFormat(trimmed)) {
      setUsernameStatus('invalid');
      return;
    }
    setUsernameStatus('checking');
    const seq = ++usernameCheckSeqRef.current;
    const timer = window.setTimeout(() => {
      void checkUsername(trimmed)
        .then((res) => {
          if (usernameCheckSeqRef.current !== seq) return;
          setUsernameStatus(res.available ? 'available' : 'taken');
        })
        .catch(() => {
          if (usernameCheckSeqRef.current !== seq) return;
          setUsernameStatus('idle');
        });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [tab, accountView, regUsername, checkUsername]);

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
      if (previewMode || !desktop) {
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
    setStatusNotice(null);
    setTab(nextTab);
  };

  const switchAccountView = (nextView: AccountSubView) => {
    setActionError(null);
    setStatusNotice(null);
    if (nextView === 'reset') {
      setResetStep('request');
      setResetOtp('');
      setResetNewPassword('');
      setResetConfirmPassword('');
      if (!resetIdentifier && signInIdentifier.trim()) {
        setResetIdentifier(signInIdentifier.trim());
      }
    }
    setAccountView(nextView);
  };

  const closeModal = useCallback(() => {
    stopCamera();
    if (previewMode) {
      if (window.location.hash === PREVIEW_HASH) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
      onExitPreview();
    }
    setOpen(false);
  }, [previewMode, onExitPreview, setOpen, stopCamera]);

  const finishBitChordAuth = useCallback(async () => {
    void syncBitChordCloud();
    if (desktop && !previewMode) {
      const res = await useYtLinkStore.getState().syncCloudYouTubeOnSignIn();
      if (!res.ytSignedIn) {
        setActionError(null);
        setStatusNotice(null);
        setTab('account');
        setAccountView('connect-yt');
        return;
      }
    }
    closeModal();
  }, [desktop, previewMode, closeModal]);

  const handleBitChordSignIn = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setActionError(null);
    setStatusNotice(null);
    if (!signInIdentifier.trim()) {
      setActionError('Enter your username or email address.');
      return;
    }
    if (!signInPassword) {
      setActionError('Enter your password.');
      return;
    }
    setSigningIn(true);
    try {
      await loginAccount({
        identifier: signInIdentifier,
        password: signInPassword,
        keepSignedIn,
      });
      await finishBitChordAuth();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleBitChordRegister = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setActionError(null);
    setStatusNotice(null);
    if (!isValidEmailFormat(regEmail)) {
      setActionError('Enter a valid email address for password recovery and sign-in.');
      return;
    }
    if (!isValidUsernameFormat(regUsername)) {
      setActionError(
        "Username must be 3 to 24 characters using letters, numbers, '.', '_', or '-'.",
      );
      return;
    }
    if (usernameStatus === 'taken') {
      setActionError('That username is already taken. Choose another one.');
      return;
    }
    if (regPassword.length < MIN_PASSWORD_LEN) {
      setActionError(`Password must be at least ${MIN_PASSWORD_LEN} characters.`);
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setActionError('Passwords do not match.');
      return;
    }
    setSigningIn(true);
    try {
      await registerAccount({
        email: regEmail,
        username: regUsername,
        password: regPassword,
        keepSignedIn,
      });
      await finishBitChordAuth();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not create account.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleRequestResetOtp = async (ev?: React.FormEvent) => {
    ev?.preventDefault();
    setActionError(null);
    setStatusNotice(null);
    const trimmed = resetIdentifier.trim();
    if (!trimmed) {
      setActionError('Enter the email address or username registered with your account.');
      return;
    }
    setSigningIn(true);
    try {
      const res = await requestReset(trimmed);
      setResetMaskedEmail(res.maskedEmail);
      setResetStep('verify');
      setResendCooldownSec(60);
      setStatusNotice(
        res.maskedEmail
          ? `6-digit reset code sent to ${res.maskedEmail}.`
          : 'If an account matches, a 6-digit reset code has been sent.',
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not send reset code.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleVerifyResetOtp = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setActionError(null);
    setStatusNotice(null);
    const digits = sanitizePairingCode(resetOtp, 'numeric');
    if (digits.length < 6) {
      setActionError('Enter the full 6-digit code from your email.');
      return;
    }
    if (resetNewPassword.length < MIN_PASSWORD_LEN) {
      setActionError(`New password must be at least ${MIN_PASSWORD_LEN} characters.`);
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setActionError('New passwords do not match.');
      return;
    }
    setSigningIn(true);
    try {
      await verifyReset({
        identifier: resetIdentifier,
        token: digits,
        newPassword: resetNewPassword,
        keepSignedIn,
      });
      await finishBitChordAuth();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Invalid or expired 6-digit code.');
    } finally {
      setSigningIn(false);
    }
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
    if (previewMode || !desktop) {
      setActionError('Preview mode: Google Sign-In opens a desktop window in the installed app.');
      return;
    }
    setGoogleOpening(true);
    try {
      await useYtLinkStore.getState().beginInteractiveYouTubeConnect(keepSignedIn);
      closeModal();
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
      if (desktop && !previewMode) {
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

  const isConnectYt = tab === 'account' && accountView === 'connect-yt';

  const headerTitle = isConnectYt
    ? 'Connect YouTube Music?'
    : tab === 'account'
      ? accountView === 'register'
        ? 'Create BitChord Account'
        : accountView === 'reset'
          ? 'Reset Password'
          : 'Sign in to BitChord'
      : 'Sign in to BitChord';

  const headerSubtitle = isConnectYt
    ? 'Link YouTube Music so your library, playlists, and recommendations stay synced.'
    : tab === 'account'
      ? accountView === 'register'
        ? 'Sync albums, stats, Smart AutoPlay, and settings across any device.'
        : accountView === 'reset'
          ? 'Verify your email with a 6-digit code to set a new password.'
          : 'Sign in with your username or email without needing Google.'
      : 'Connect your YouTube Music session from another device or Google.';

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
        className="flex max-h-[min(94vh,840px)] w-[min(460px,95vw)] flex-col overflow-hidden rounded-[22px] border border-(--labelDivider) bg-(--systemStandardThickMaterialSover) text-primary shadow-[0_24px_64px_rgba(0,0,0,0.48)] animate-zoom"
        style={{ backdropFilter: 'saturate(200%) blur(26px)' }}
        onClick={(ev) => ev.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-(--labelDivider) px-5 pt-3.5 pb-3">
          <div className="min-w-0">
            <h2 id="quick-signin-title" className="type-[700_18px/22px] text-primary">
              {headerTitle}
            </h2>
            <p id="quick-signin-subtitle" className="mt-0.5 type-footnote text-secondary">
              {headerSubtitle}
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
          {desktop && !isConnectYt && (
            <div
              role="tablist"
              aria-label="Sign-in methods"
              className="grid grid-cols-3 gap-1 rounded-[12px] border border-(--labelDivider) bg-quinary p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'account'}
                onClick={() => handleTabChange('account')}
                className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-[9px] px-2 text-[12px] font-semibold transition-colors sm:text-[13px] ${
                  tab === 'account'
                    ? 'bg-page text-primary shadow-xs'
                    : 'text-secondary hover:text-primary'
                }`}
              >
                <UserRound size={15} aria-hidden="true" />
                <span>BitChord</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'code'}
                onClick={() => handleTabChange('code')}
                className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-[9px] px-2 text-[12px] font-semibold transition-colors sm:text-[13px] ${
                  tab === 'code'
                    ? 'bg-page text-primary shadow-xs'
                    : 'text-secondary hover:text-primary'
                }`}
              >
                <KeyRound size={15} aria-hidden="true" />
                <span>6-Digit Code</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'qr'}
                onClick={() => handleTabChange('qr')}
                className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-[9px] px-2 text-[12px] font-semibold transition-colors sm:text-[13px] ${
                  tab === 'qr'
                    ? 'bg-page text-primary shadow-xs'
                    : 'text-secondary hover:text-primary'
                }`}
              >
                <QrCode size={15} aria-hidden="true" />
                <span>Scan QR</span>
              </button>
            </div>
          )}

          {tab === 'account' && accountView === 'signin' && (
            <form
              role="tabpanel"
              aria-label="BitChord account sign-in"
              onSubmit={(ev) => void handleBitChordSignIn(ev)}
              className="space-y-3.5 rounded-[16px] border border-(--labelDivider) bg-quinary/60 p-4"
            >
              <div className="space-y-1.5">
                <label htmlFor="bc-signin-id" className="block type-callout-emphasized text-primary">
                  Username or email
                </label>
                <input
                  id="bc-signin-id"
                  type="text"
                  autoComplete="username"
                  placeholder="username or you@example.com"
                  value={signInIdentifier}
                  disabled={signingIn}
                  onChange={(ev) => {
                    setSignInIdentifier(ev.target.value);
                    setActionError(null);
                  }}
                  className={FIELD_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="bc-signin-pw" className="block type-callout-emphasized text-primary">
                    Password
                  </label>
                  <button
                    type="button"
                    onClick={() => switchAccountView('reset')}
                    className="min-h-[32px] px-1 type-callout-emphasized text-key hover:underline"
                  >
                    Forgot password?
                  </button>
                </div>
                <PasswordInput
                  id="bc-signin-pw"
                  value={signInPassword}
                  onChange={(val) => {
                    setSignInPassword(val);
                    setActionError(null);
                  }}
                  placeholder="Enter your password"
                  autoComplete="current-password"
                  disabled={signingIn}
                  showPassword={showSignInPassword}
                  onToggleShow={() => setShowSignInPassword((v) => !v)}
                />
              </div>

              <button
                type="submit"
                disabled={signingIn}
                className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-pill bg-key-bg px-4 text-[14px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                <LogIn size={16} aria-hidden="true" />
                <span>{signingIn ? 'Signing in...' : 'Sign In'}</span>
              </button>

              <p className="pt-0.5 text-center type-callout text-secondary">
                New to BitChord?{' '}
                <button
                  type="button"
                  onClick={() => switchAccountView('register')}
                  className="font-semibold text-key hover:underline"
                >
                  Create an account
                </button>
              </p>
            </form>
          )}

          {tab === 'account' && accountView === 'register' && (
            <form
              role="tabpanel"
              aria-label="Create BitChord account"
              onSubmit={(ev) => void handleBitChordRegister(ev)}
              className="space-y-3 rounded-[16px] border border-(--labelDivider) bg-quinary/60 p-4"
            >
              <div className="space-y-1">
                <label htmlFor="bc-reg-email" className="block type-callout-emphasized text-primary">
                  Email
                </label>
                <input
                  id="bc-reg-email"
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={regEmail}
                  disabled={signingIn}
                  onChange={(ev) => {
                    setRegEmail(ev.target.value);
                    setActionError(null);
                  }}
                  className={FIELD_INPUT_CLASS}
                />
                <p className="type-caption-1 text-secondary">
                  Used for 6-digit password recovery and email sign-in.
                </p>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="bc-reg-username" className="block type-callout-emphasized text-primary">
                    Username
                  </label>
                  {usernameStatus === 'checking' && (
                    <span className="type-caption-1 text-secondary">Checking...</span>
                  )}
                  {usernameStatus === 'available' && (
                    <span className="inline-flex items-center gap-1 type-caption-1 font-medium text-green">
                      <Check size={12} aria-hidden="true" />
                      Available
                    </span>
                  )}
                  {usernameStatus === 'taken' && (
                    <span className="type-caption-1 font-medium text-red">Already taken</span>
                  )}
                  {usernameStatus === 'invalid' && (
                    <span className="type-caption-1 text-red">3-24 chars: letters, numbers, . _ -</span>
                  )}
                </div>
                <input
                  id="bc-reg-username"
                  type="text"
                  autoComplete="username"
                  placeholder="Choose a username"
                  value={regUsername}
                  disabled={signingIn}
                  onChange={(ev) => {
                    setRegUsername(ev.target.value);
                    setActionError(null);
                  }}
                  className={FIELD_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="bc-reg-pw" className="block type-callout-emphasized text-primary">
                  Password
                </label>
                <PasswordInput
                  id="bc-reg-pw"
                  value={regPassword}
                  onChange={(val) => {
                    setRegPassword(val);
                    setActionError(null);
                  }}
                  placeholder={`At least ${MIN_PASSWORD_LEN} characters`}
                  autoComplete="new-password"
                  disabled={signingIn}
                  showPassword={showRegPassword}
                  onToggleShow={() => setShowRegPassword((v) => !v)}
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="bc-reg-pw2" className="block type-callout-emphasized text-primary">
                  Confirm password
                </label>
                <input
                  id="bc-reg-pw2"
                  type={showRegPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  placeholder="Re-enter password"
                  value={regConfirmPassword}
                  disabled={signingIn}
                  onChange={(ev) => {
                    setRegConfirmPassword(ev.target.value);
                    setActionError(null);
                  }}
                  className={FIELD_INPUT_CLASS}
                />
              </div>

              <button
                type="submit"
                disabled={signingIn}
                className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-pill bg-key-bg px-4 text-[14px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                <UserRound size={16} aria-hidden="true" />
                <span>{signingIn ? 'Creating account...' : 'Create Account'}</span>
              </button>

              <p className="pt-0.5 text-center type-callout text-secondary">
                Already have an account?{' '}
                <button
                  type="button"
                  onClick={() => switchAccountView('signin')}
                  className="font-semibold text-key hover:underline"
                >
                  Sign in
                </button>
              </p>
            </form>
          )}

          {tab === 'account' && accountView === 'reset' && (
            resetStep === 'request' ? (
              <form
                role="tabpanel"
                aria-label="Request password reset code"
                onSubmit={(ev) => void handleRequestResetOtp(ev)}
                className="space-y-3.5 rounded-[16px] border border-(--labelDivider) bg-quinary/60 p-4"
              >
                <p className="type-callout text-secondary">
                  Enter the email address or username for your account. We will send a 6-digit reset
                  code to your registered email.
                </p>

                <div className="space-y-1.5">
                  <label htmlFor="bc-reset-id" className="block type-callout-emphasized text-primary">
                    Email or username
                  </label>
                  <input
                    id="bc-reset-id"
                    type="text"
                    autoComplete="username"
                    placeholder="you@example.com or username"
                    value={resetIdentifier}
                    disabled={signingIn}
                    onChange={(ev) => {
                      setResetIdentifier(ev.target.value);
                      setActionError(null);
                    }}
                    className={FIELD_INPUT_CLASS}
                  />
                </div>

                <button
                  type="submit"
                  disabled={signingIn}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-pill bg-key-bg px-4 text-[14px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  <Mail size={16} aria-hidden="true" />
                  <span>{signingIn ? 'Sending 6-digit code...' : 'Send 6-Digit Code'}</span>
                </button>

                <p className="pt-0.5 text-center type-callout text-secondary">
                  Remembered your password?{' '}
                  <button
                    type="button"
                    onClick={() => switchAccountView('signin')}
                    className="font-semibold text-key hover:underline"
                  >
                    Back to sign in
                  </button>
                </p>
              </form>
            ) : (
              <form
                role="tabpanel"
                aria-label="Verify 6-digit reset code"
                onSubmit={(ev) => void handleVerifyResetOtp(ev)}
                className="space-y-3.5 rounded-[16px] border border-(--labelDivider) bg-quinary/60 p-4"
              >
                <div className="space-y-1 text-center">
                  <p className="type-callout-emphasized text-primary">
                    Enter 6-digit code from email
                  </p>
                  <p className="type-caption-1 text-secondary">
                    {resetMaskedEmail
                      ? `Sent to ${resetMaskedEmail}`
                      : 'Check your inbox for the 6-digit recovery code.'}
                  </p>
                </div>

                <div className="flex justify-center">
                  <PairingCodeBoxes
                    groupId="reset-otp-input"
                    mode="numeric"
                    value={resetOtp}
                    disabled={signingIn}
                    ariaLabel="6-digit recovery code"
                    onChange={(nextOtp) => {
                      setResetOtp(nextOtp);
                      setActionError(null);
                    }}
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="bc-reset-pw" className="block type-callout-emphasized text-primary">
                    New password
                  </label>
                  <PasswordInput
                    id="bc-reset-pw"
                    value={resetNewPassword}
                    onChange={(val) => {
                      setResetNewPassword(val);
                      setActionError(null);
                    }}
                    placeholder={`At least ${MIN_PASSWORD_LEN} characters`}
                    autoComplete="new-password"
                    disabled={signingIn}
                    showPassword={showResetPassword}
                    onToggleShow={() => setShowResetPassword((v) => !v)}
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="bc-reset-pw2" className="block type-callout-emphasized text-primary">
                    Confirm new password
                  </label>
                  <input
                    id="bc-reset-pw2"
                    type={showResetPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder="Re-enter new password"
                    value={resetConfirmPassword}
                    disabled={signingIn}
                    onChange={(ev) => {
                      setResetConfirmPassword(ev.target.value);
                      setActionError(null);
                    }}
                    className={FIELD_INPUT_CLASS}
                  />
                </div>

                <button
                  type="submit"
                  disabled={signingIn}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-pill bg-key-bg px-4 text-[14px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  <KeyRound size={16} aria-hidden="true" />
                  <span>{signingIn ? 'Updating password...' : 'Reset Password'}</span>
                </button>

                <div className="flex items-center justify-between gap-2 pt-0.5 type-callout">
                  <button
                    type="button"
                    disabled={signingIn || resendCooldownSec > 0}
                    onClick={() => void handleRequestResetOtp()}
                    className="font-semibold text-key hover:underline disabled:text-secondary disabled:no-underline"
                  >
                    {resendCooldownSec > 0
                      ? `Resend in ${resendCooldownSec}s`
                      : 'Resend code'}
                  </button>
                  <button
                    type="button"
                    disabled={signingIn}
                    onClick={() => {
                      setResetStep('request');
                      setActionError(null);
                      setStatusNotice(null);
                    }}
                    className="text-secondary hover:text-primary"
                  >
                    Change email/username
                  </button>
                </div>
              </form>
            )
          )}

          {tab === 'code' && (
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
                  Open Settings &gt; Account &amp; Integrations &gt; Show QR &amp; Code on a signed-in BitChord device on the same Wi-Fi.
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
          )}

          {tab === 'qr' && (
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

          {isConnectYt && (
            <div
              role="region"
              aria-label="Connect YouTube Music"
              className="space-y-4 rounded-[16px] border border-(--labelDivider) bg-quinary/60 p-4"
            >
              <div className="flex items-start gap-3">
                <span className="inline-grid size-10 flex-none place-items-center rounded-[12px] bg-white text-[#ff0033] shadow-xs">
                  <SiYoutubemusic size={22} aria-hidden="true" />
                </span>
                <p className="type-callout text-secondary">
                  Sign in to Google once so your YouTube Music library, playlists, and
                  recommendations sync with{' '}
                  <span className="font-semibold text-primary">
                    {signedInUsername ? `@${signedInUsername}` : 'your account'}
                  </span>{' '}
                  across your devices.
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  disabled={googleOpening}
                  onClick={() => void handleGoogleSignIn()}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-pill bg-key-bg px-4 text-[14px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  <SiYoutubemusic size={16} aria-hidden="true" />
                  <span>{googleOpening ? 'Opening Google Sign-In...' : 'Connect YouTube Music'}</span>
                </button>
                <button
                  type="button"
                  disabled={googleOpening}
                  onClick={closeModal}
                  className="flex min-h-[44px] w-full items-center justify-center rounded-pill border border-(--labelDivider) bg-quaternary px-4 text-[14px] font-medium text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-60"
                >
                  Later
                </button>
              </div>
            </div>
          )}

          {statusNotice && (
            <p role="status" className="px-1 type-footnote text-green">
              {statusNotice}
            </p>
          )}

          {actionError && (
            <p role="alert" className="px-1 type-footnote text-red">
              {actionError}
            </p>
          )}

          {!isConnectYt && (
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
                    ? desktop
                      ? 'Saved encrypted on this PC across app restarts.'
                      : 'Stay signed in on this browser across refreshes.'
                    : 'Held in memory only and cleared when you close BitChord.'}
                </span>
              </span>
            </label>
          )}

          {desktop && !isConnectYt && (
            <button
              type="button"
              disabled={googleOpening || signingIn}
              onClick={() => void handleGoogleSignIn()}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-pill border border-(--labelDivider) bg-quaternary px-4 text-[13px] font-semibold text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-60"
            >
              <LogIn size={15} aria-hidden="true" />
              <span>
                {googleOpening
                  ? 'Opening Google Sign-In...'
                  : 'Sign in with Google (YouTube Music)'}
              </span>
            </button>
          )}
        </div>

        {/* Bottom dismissal bar: Remind me later vs Continue without signing in */}
        {!isConnectYt && (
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
        )}
      </div>
    </div>
  );
}
