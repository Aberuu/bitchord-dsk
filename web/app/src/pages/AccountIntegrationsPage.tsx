import { useMutation, useQuery } from '@tanstack/react-query';
import { ChevronRight, Cloud, Radio, RefreshCw, UserRound } from 'lucide-react';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { SiApplemusic, SiDiscord, SiSpotify, SiYoutubemusic } from 'react-icons/si';
import { useBitChordAccount } from '@/account/accountStore';
import { syncBitChordCloud } from '@/account/cloudSync';
import { useYtLinkStore } from '@/account/ytLinkSync';
import { MIN_PASSWORD_LEN } from '@/account/supabaseClient';
import { PrefetchLink } from '@/components/PrefetchLink';
import { SubpageHeader } from '@/components/SubpageHeader';
import { desktopApi, isTauriDesktop } from '@/desktop/tauriBridge';
import { DevicePairingSection } from '@/desktop/DevicePairingSection';
import { useDiscord } from '@/extension/useDiscord';
import { useExtension } from '@/extension/useExtension';
import { useYtAuth } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import { useUi } from '@/state/ui';
import { useHistorySettings } from '@/playback/historyReporting';
import {
  AppleMusicIntegration,
  AppleMusicToggles,
  CanvasToggle,
  SpotifyIntegration,
  Toggle,
} from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

function Glyph({ Icon, color, ink }: { Icon: ComponentType<{ size?: number }>; color: string; ink?: string }) {
  return (
    <span className={settingsUi.integrationIcon} style={{ backgroundColor: color, ...(ink && { color: ink }) }}>
      <Icon size={15} />
    </span>
  );
}

function LinkRow({ to, icon, title, value }: { to: string; icon?: ReactNode; title: string; value?: string | null }) {
  return (
    <PrefetchLink to={to} className={`${icon ? settingsUi.integration : settingsUi.integrationPlain} ${settingsUi.linkRow}`}>
      {icon}
      <span className={settingsUi.integrationName}>{title}</span>
      <span className={settingsUi.value}>
        {value}
        <ChevronRight size={16} aria-hidden="true" />
      </span>
    </PrefetchLink>
  );
}

function youtubeText(auth: ReturnType<typeof useYtAuth>): string {
  if (auth.state === 'checking') return 'Checking…';
  if (auth.state === 'unavailable') return 'Unavailable';
  const { browserSignedIn, connected, active } = auth.auth;
  if (!browserSignedIn) return 'Not signed in';
  if (!connected) return 'Disconnected';
  return active ? active.name : 'Signed in';
}

function ScrobblingSection() {
  const [lbToken, setLbToken] = useState('');
  const [lfmKey, setLfmKey] = useState('');
  const [lfmSecret, setLfmSecret] = useState('');
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const stateQuery = useQuery({
    queryKey: ['desktop', 'scrobble'],
    queryFn: () => desktopApi.scrobbleGetState(),
  });

  const save = useMutation({
    mutationFn: desktopApi.scrobbleUpdateConfig,
    onSuccess: (next) => {
      queryClient.setQueryData(['desktop', 'scrobble'], next);
      setFeedback('Scrobbling settings saved.');
    },
    onError: (err) => setFeedback(String(err)),
  });

  const startLfm = useMutation({
    mutationFn: () => desktopApi.scrobbleLastfmStart(),
    onSuccess: (res) => {
      setPendingToken(res.token);
      window.open(res.authUrl, '_blank', 'noreferrer');
      setFeedback('Approve BitChord in the browser tab, then click Complete Sign-In.');
    },
    onError: (err) => setFeedback(String(err)),
  });

  const finishLfm = useMutation({
    mutationFn: (tok: string) => desktopApi.scrobbleLastfmFinish(tok),
    onSuccess: (next) => {
      queryClient.setQueryData(['desktop', 'scrobble'], next);
      setPendingToken(null);
      setFeedback(`Connected Last.fm as ${next.lastfmUsername ?? 'your account'}.`);
    },
    onError: (err) => setFeedback(String(err)),
  });

  const disconnectLfm = useMutation({
    mutationFn: () => desktopApi.scrobbleDisconnectLastfm(),
    onSuccess: (next) => {
      queryClient.setQueryData(['desktop', 'scrobble'], next);
      setFeedback('Disconnected from Last.fm.');
    },
  });

  const st = stateQuery.data;

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>Scrobbling</h2>
      <section className={settingsUi.group}>
        <div className={settingsUi.integration}>
          <Glyph Icon={Radio} color="#d51007" />
          <span className={settingsUi.integrationName}>Last.fm / Libre.fm</span>
          <span className={settingsUi.value}>
            <span>
              {st?.lastfmConnected
                ? `Signed in as ${st.lastfmUsername}`
                : st?.lastfmConfigured
                  ? 'API keys saved'
                  : 'Not configured'}
            </span>
            {st?.lastfmConnected ? (
              <button type="button" className={settingsUi.inlineButton} onClick={() => disconnectLfm.mutate()}>
                Disconnect
              </button>
            ) : pendingToken ? (
              <button type="button" className={settingsUi.inlineButton} onClick={() => finishLfm.mutate(pendingToken)}>
                Complete Sign-In
              </button>
            ) : st?.lastfmConfigured ? (
              <button type="button" className={settingsUi.inlineButton} onClick={() => startLfm.mutate()}>
                Connect
              </button>
            ) : null}
          </span>
        </div>

        <form
          className="relative flex flex-col gap-2.5 px-4 py-3 hairline-[16px]"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({
              ...(lfmKey.trim() && { lastfmApiKey: lfmKey.trim() }),
              ...(lfmSecret.trim() && { lastfmApiSecret: lfmSecret.trim() }),
              ...(lbToken.trim() && { listenbrainzToken: lbToken.trim() }),
            });
            setLfmKey('');
            setLfmSecret('');
            setLbToken('');
          }}
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="type-callout text-secondary">Last.fm API Key</span>
              <input
                type="text"
                className="rounded-[10px] border-0 bg-quaternary px-3 py-1.5 type-body text-primary"
                placeholder={st?.lastfmConfigured ? 'Configured (enter to replace)' : 'Paste API key'}
                value={lfmKey}
                onChange={(e) => setLfmKey(e.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="type-callout text-secondary">Last.fm Shared Secret</span>
              <input
                type="password"
                className="rounded-[10px] border-0 bg-quaternary px-3 py-1.5 type-body text-primary"
                placeholder={st?.lastfmConfigured ? 'Configured (enter to replace)' : 'Paste shared secret'}
                value={lfmSecret}
                onChange={(e) => setLfmSecret(e.currentTarget.value)}
              />
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className="type-callout text-secondary">ListenBrainz User Token</span>
            <input
              type="password"
              className="rounded-[10px] border-0 bg-quaternary px-3 py-1.5 type-body text-primary"
              placeholder={st?.listenbrainzConnected ? 'Token saved in Windows vault (enter to replace)' : 'Paste ListenBrainz token'}
              value={lbToken}
              onChange={(e) => setLbToken(e.currentTarget.value)}
            />
          </label>
          <div className="flex items-center justify-between pt-1">
            <span className="type-callout text-secondary">
              {st?.listenbrainzConnected ? 'ListenBrainz connected' : 'ListenBrainz not connected'}
            </span>
            <button
              type="submit"
              disabled={!lfmKey.trim() && !lfmSecret.trim() && !lbToken.trim()}
              className="rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white disabled:opacity-45"
            >
              Save Credentials
            </button>
          </div>
        </form>

        <Toggle
          label="Scrobble Primary Artist Only"
          detail="Strips featured artists so scrobbles group under the main artist."
          checked={st?.primaryArtistOnly ?? false}
          onChange={(primaryArtistOnly) => save.mutate({ primaryArtistOnly })}
        />
      </section>
      {feedback && <p className={settingsUi.footer}>{feedback}</p>}
    </>
  );
}

function BitChordAccountSection({ desktop }: { desktop: boolean }) {
  const status = useBitChordAccount((s) => s.status);
  const session = useBitChordAccount((s) => s.session);
  const persistence = useBitChordAccount((s) => s.persistence);
  const syncStatus = useBitChordAccount((s) => s.syncStatus);
  const lastSyncedAtMs = useBitChordAccount((s) => s.lastSyncedAtMs);
  const syncError = useBitChordAccount((s) => s.syncError);
  const updateDisplayName = useBitChordAccount((s) => s.updateDisplayName);
  const changePassword = useBitChordAccount((s) => s.changePassword);
  const promoteSession = useBitChordAccount((s) => s.promoteSession);
  const signOut = useBitChordAccount((s) => s.signOut);
  const openQuickSignIn = useUi((s) => s.openQuickSignIn);
  const yt = useYtAuth();
  const ytLink = useYtLinkStore();
  const ytSignedIn = yt.state === 'ready' && yt.auth.signedIn;

  const [displayNameDraft, setDisplayNameDraft] = useState(session?.displayName ?? '');
  const [savingName, setSavingName] = useState(false);
  const [nameFeedback, setNameFeedback] = useState<string | null>(null);

  const [passwordFormOpen, setPasswordFormOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordFeedback, setPasswordFeedback] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  useEffect(() => {
    setDisplayNameDraft(session?.displayName ?? '');
  }, [session?.displayName]);

  useEffect(() => {
    if (!desktop || status !== 'signed_in' || !session) return;
    void useYtLinkStore.getState().refreshCloudLinkStatus();
  }, [desktop, status, session?.userId]);

  if (status === 'signed_in' && session) {
    const syncLabel =
      syncStatus === 'syncing'
        ? 'Syncing cloud data...'
        : syncStatus === 'error'
          ? syncError || 'Sync failed'
          : lastSyncedAtMs
            ? `Last synced ${new Date(lastSyncedAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
            : 'Ready to sync';

    const ytLinkBusy = ytLink.linkStatus === 'checking' || ytLink.linkStatus === 'syncing';
    const ytLinkStatusText =
      ytLink.linkStatus === 'checking'
        ? 'Checking cloud link...'
        : ytLink.linkStatus === 'syncing'
          ? 'Syncing YouTube session...'
          : ytLink.linkError
            ? ytLink.linkError
            : ytLink.cloudLinked && ytLink.localConflictAvailable
              ? `Cloud session available (${ytLink.cloudAccountLabel ?? 'YouTube'})`
              : ytLink.cloudLinked
                ? `Synced as ${ytLink.cloudAccountLabel ?? 'YouTube Music'}`
                : ytSignedIn
                  ? 'Connected on this PC only'
                  : 'Not connected';
    const keepYtPersisted = persistence === 'persistent';

    return (
      <>
        <h2 className={settingsUi.sectionHeader}>BitChord Account</h2>
        <section className={settingsUi.group}>
          <div className="relative flex flex-col gap-3 px-4 py-3 type-title-3 hairline-[56px] sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3.5">
              <Glyph Icon={UserRound} color="#d60017" />
              <span className={settingsUi.rowText}>
                <span className="truncate font-semibold text-primary">
                  {session.displayName || session.username}
                </span>
                <span className={settingsUi.rowDetail}>
                  @{session.username} · {session.email}
                  {persistence === 'temporary' ? ' · Temporary session' : ''}
                </span>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:flex-none sm:justify-end">
              {persistence === 'temporary' && (
                <button
                  type="button"
                  className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover sm:min-h-[34px] sm:px-3.5"
                  onClick={() => void promoteSession()}
                >
                  Save to PC
                </button>
              )}
              <button
                type="button"
                className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover sm:min-h-[34px] sm:px-3.5"
                onClick={() => void signOut()}
              >
                Sign Out
              </button>
            </div>
          </div>

          <form
            className="relative flex flex-wrap items-end justify-between gap-2.5 px-4 py-3 hairline-[16px]"
            onSubmit={(ev) => {
              ev.preventDefault();
              setNameFeedback(null);
              setSavingName(true);
              void updateDisplayName(displayNameDraft)
                .then(() => setNameFeedback('Display name updated.'))
                .catch((err) => setNameFeedback(err instanceof Error ? err.message : 'Update failed.'))
                .finally(() => setSavingName(false));
            }}
          >
            <label className="flex min-w-[200px] flex-1 flex-col gap-1">
              <span className="type-callout text-secondary">Display Name</span>
              <input
                type="text"
                value={displayNameDraft}
                disabled={savingName}
                onChange={(ev) => {
                  setDisplayNameDraft(ev.currentTarget.value);
                  setNameFeedback(null);
                }}
                placeholder="Your display name"
                className="min-h-[38px] rounded-[10px] border-0 bg-quaternary px-3 py-1.5 type-body text-primary"
              />
            </label>
            <button
              type="submit"
              disabled={
                savingName ||
                !displayNameDraft.trim() ||
                displayNameDraft.trim() === (session.displayName || session.username)
              }
              className="min-h-[38px] rounded-pill bg-quaternary px-3.5 py-1.5 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-45"
            >
              {savingName ? 'Saving...' : 'Save Name'}
            </button>
            {nameFeedback && (
              <p className="w-full type-caption-1 text-secondary">{nameFeedback}</p>
            )}
          </form>

          <div className="relative flex flex-col gap-3 px-4 py-3 type-title-3 hairline-[56px] sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3.5">
              <Glyph Icon={Cloud} color="#007aff" />
              <span className={settingsUi.rowText}>
                <span>Cloud Sync</span>
                <span className={settingsUi.rowDetail}>
                  Albums, listening history, Smart AutoPlay taste, and portable settings.
                </span>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 type-body-reduced text-secondary sm:flex-none sm:justify-end">
              <span className={syncStatus === 'error' ? 'text-red' : undefined}>{syncLabel}</span>
              <button
                type="button"
                disabled={syncStatus === 'syncing'}
                className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-50 sm:min-h-[34px] sm:px-3.5"
                onClick={() => void syncBitChordCloud()}
              >
                <RefreshCw
                  size={13}
                  className={syncStatus === 'syncing' ? 'animate-spin' : undefined}
                  aria-hidden="true"
                />
                <span>Sync Now</span>
              </button>
            </div>
          </div>

          {desktop && (
            <div className="relative flex flex-col gap-3 px-4 py-3 type-title-3 hairline-[56px] sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 flex-1 items-start gap-3.5 sm:items-center">
                <Glyph Icon={SiYoutubemusic} color="#ffffff" ink="#ff0033" />
                <span className={settingsUi.rowText}>
                  <span>YouTube Music Cloud Sync</span>
                  <span className={settingsUi.rowDetail}>
                    Encrypted YouTube Music session synced across devices linked to @{session.username}.
                  </span>
                  <span
                    className={`mt-0.5 type-caption-1 font-medium ${ytLink.linkError ? 'text-red' : 'text-secondary'}`}
                    role={ytLink.linkError ? 'alert' : undefined}
                  >
                    {ytLinkStatusText}
                  </span>
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 pl-[40px] sm:flex-none sm:justify-end sm:pl-0">
                {ytLink.cloudLinked && (ytLink.localConflictAvailable || !ytSignedIn) && (
                  <button
                    type="button"
                    disabled={ytLinkBusy}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-50 sm:min-h-[34px] sm:px-3.5"
                    onClick={() => void ytLink.restoreYouTubeFromCloud()}
                  >
                    Restore
                  </button>
                )}
                {ytSignedIn && !ytLink.cloudLinked && (
                  <button
                    type="button"
                    disabled={ytLinkBusy}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-50 sm:min-h-[34px] sm:px-3.5"
                    onClick={() => void ytLink.pushCurrentYouTubeToCloud()}
                  >
                    Sync to Cloud
                  </button>
                )}
                {ytSignedIn && ytLink.cloudLinked && (
                  <button
                    type="button"
                    disabled={ytLinkBusy}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-50 sm:min-h-[34px] sm:px-3.5"
                    onClick={() => void ytLink.pushCurrentYouTubeToCloud()}
                  >
                    Update Cloud
                  </button>
                )}
                {ytLink.cloudLinked && (
                  <button
                    type="button"
                    disabled={ytLinkBusy}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover disabled:opacity-50 sm:min-h-[34px] sm:px-3.5"
                    onClick={() => void ytLink.unlinkYouTubeFromCloud()}
                  >
                    Unlink Cloud
                  </button>
                )}
                {!ytSignedIn && !ytLink.cloudLinked && !ytLink.linkError && (
                  <button
                    type="button"
                    disabled={ytLinkBusy}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-key-bg px-4 type-callout-emphasized text-white transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[34px] sm:px-3.5"
                    onClick={() => void ytLink.beginInteractiveYouTubeConnect(keepYtPersisted)}
                  >
                    Connect YouTube Music
                  </button>
                )}
                {ytLink.linkError && !ytSignedIn && (
                  <button
                    type="button"
                    disabled={ytLinkBusy}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-key-bg px-4 type-callout-emphasized text-white transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[34px] sm:px-3.5"
                    onClick={() => void ytLink.beginInteractiveYouTubeConnect(keepYtPersisted)}
                  >
                    Reconnect
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="relative flex flex-col gap-3 px-4 py-3 type-title-3 hairline-[16px] sm:flex-row sm:items-center sm:justify-between">
            <span className={settingsUi.rowText}>
              <span>Password</span>
              <span className={settingsUi.rowDetail}>
                Update your BitChord password or recover via 6-digit email OTP when signed out.
              </span>
            </span>
            <button
              type="button"
              className="inline-flex min-h-[44px] self-start items-center justify-center rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover sm:min-h-[34px] sm:self-auto sm:px-3.5"
              onClick={() => {
                setPasswordFormOpen((open) => !open);
                setPasswordError(null);
                setPasswordFeedback(null);
              }}
            >
              {passwordFormOpen ? 'Cancel' : 'Change Password'}
            </button>
          </div>

          {passwordFormOpen && (
            <form
              className="relative flex flex-col gap-2.5 px-4 py-3 hairline-[16px]"
              onSubmit={(ev) => {
                ev.preventDefault();
                setPasswordError(null);
                setPasswordFeedback(null);
                if (!currentPassword) {
                  setPasswordError('Enter your current password.');
                  return;
                }
                if (newPassword.length < MIN_PASSWORD_LEN) {
                  setPasswordError(`New password must be at least ${MIN_PASSWORD_LEN} characters.`);
                  return;
                }
                if (newPassword !== confirmNewPassword) {
                  setPasswordError('New passwords do not match.');
                  return;
                }
                setSavingPassword(true);
                void changePassword(currentPassword, newPassword)
                  .then(() => {
                    setCurrentPassword('');
                    setNewPassword('');
                    setConfirmNewPassword('');
                    setPasswordFormOpen(false);
                    setPasswordFeedback('Password updated.');
                  })
                  .catch((err) => {
                    setPasswordError(err instanceof Error ? err.message : 'Password update failed.');
                  })
                  .finally(() => setSavingPassword(false));
              }}
            >
              <label className="flex flex-col gap-1">
                <span className="type-callout text-secondary">Current Password</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  disabled={savingPassword}
                  onChange={(ev) => setCurrentPassword(ev.currentTarget.value)}
                  placeholder="Enter current password"
                  className="min-h-[38px] rounded-[10px] border-0 bg-quaternary px-3 py-1.5 type-body text-primary"
                />
              </label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="type-callout text-secondary">New Password</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    disabled={savingPassword}
                    onChange={(ev) => setNewPassword(ev.currentTarget.value)}
                    placeholder={`At least ${MIN_PASSWORD_LEN} characters`}
                    className="min-h-[38px] rounded-[10px] border-0 bg-quaternary px-3 py-1.5 type-body text-primary"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="type-callout text-secondary">Confirm New Password</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={confirmNewPassword}
                    disabled={savingPassword}
                    onChange={(ev) => setConfirmNewPassword(ev.currentTarget.value)}
                    placeholder="Re-enter new password"
                    className="min-h-[38px] rounded-[10px] border-0 bg-quaternary px-3 py-1.5 type-body text-primary"
                  />
                </label>
              </div>
              {passwordError && (
                <p role="alert" className="type-callout text-red">
                  {passwordError}
                </p>
              )}
              <div className="flex justify-end pt-1">
                <button
                  type="submit"
                  disabled={savingPassword}
                  className="min-h-[38px] rounded-pill bg-key-bg px-4 py-1.5 type-callout-emphasized text-white disabled:opacity-55"
                >
                  {savingPassword ? 'Updating...' : 'Update Password'}
                </button>
              </div>
            </form>
          )}
        </section>
        {passwordFeedback && <p className={settingsUi.footer}>{passwordFeedback}</p>}
      </>
    );
  }

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>BitChord Account</h2>
      <section className={settingsUi.group}>
        <div className="relative flex flex-col gap-3 px-4 py-3.5 type-title-3 hairline-[16px] sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-3.5 sm:items-center">
            <Glyph Icon={UserRound} color="#d60017" />
            <span className={settingsUi.rowText}>
              <span>Not signed in</span>
              <span className={settingsUi.rowDetail}>
                Sign in with username or email to sync albums, listening stats, Smart AutoPlay, and settings.
              </span>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 pl-[40px] sm:flex-none sm:justify-end sm:pl-0">
            <button
              type="button"
              className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-quaternary px-4 type-callout-emphasized text-primary transition-colors hover:bg-tracklist-hover sm:min-h-[34px] sm:px-3.5"
              onClick={() => openQuickSignIn('signin')}
            >
              Sign In
            </button>
            <button
              type="button"
              className="inline-flex min-h-[44px] items-center justify-center rounded-pill bg-key-bg px-4 type-callout-emphasized text-white transition-opacity hover:opacity-90 sm:min-h-[34px] sm:px-3.5"
              onClick={() => openQuickSignIn('register')}
            >
              Create Account
            </button>
          </div>
        </div>
      </section>
    </>
  );
}

export default function AccountIntegrationsPage() {
  const previewPairing =
    typeof window !== 'undefined' &&
    (window.location.hash === '#preview-pairing' || window.location.hash === '#preview-1key');
  const desktop = isTauriDesktop();
  const effectiveDesktop = desktop || previewPairing;
  const bcStatus = useBitChordAccount((s) => s.status);
  const bcPersistence = useBitChordAccount((s) => s.persistence);
  const extension = useExtension();
  const yt = useYtAuth();
  const discord = useDiscord();
  const shareHistory = useHistorySettings((s) => s.share);
  const setShareHistory = useHistorySettings((s) => s.setShare);

  const present = extension.state === 'present';
  const discordText =
    discord.state === 'ready' && discord.discord.connected
      ? discord.discord.enabled
        ? 'On'
        : 'Off'
      : discord.state === 'ready' && discord.discord.available
        ? 'Not connected'
        : null;

  return (
    <div className={settingsUi.centered}>
      <SubpageHeader title="Account & Integrations" backTo="/settings" />
      <div className={settingsUi.body}>
        <BitChordAccountSection desktop={desktop} />

        <h2 className={settingsUi.sectionHeader}>Connected Services</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.integration}>
            <Glyph Icon={SiYoutubemusic} color="#ffffff" ink="#ff0033" />
            <span className={settingsUi.integrationName}>YouTube Music</span>
            <span className={settingsUi.value}>
              <span>{youtubeText(yt)}</span>
              {desktop && (
                <button
                  type="button"
                  className={`${settingsUi.inlineButton} min-h-[44px] px-4 sm:min-h-0 sm:px-2.5`}
                  onClick={() =>
                    yt.state === 'ready' && yt.auth.signedIn
                      ? void desktopApi.signOutYt().then(() => {
                          void queryClient.invalidateQueries({ queryKey: ['desktop', 'session-meta'] });
                        })
                      : void useYtLinkStore
                          .getState()
                          .beginInteractiveYouTubeConnect(
                            bcStatus === 'signed_in' ? bcPersistence === 'persistent' : true,
                          )
                  }
                >
                  {yt.state === 'ready' && yt.auth.signedIn ? 'Sign Out' : 'Sign In'}
                </button>
              )}
            </span>
          </div>

          <div className={settingsUi.integration}>
            <Glyph Icon={SiSpotify} color="#1ed760" />
            <span className={settingsUi.integrationName}>Spotify</span>
            {present ? <SpotifyIntegration /> : <span className={settingsUi.value}>Unavailable</span>}
          </div>

          {present && discord.state === 'ready' && discord.discord.available && (
            <LinkRow to="/settings/discord" icon={<Glyph Icon={SiDiscord} color="#5865f2" />} title="Discord" value={discordText} />
          )}
        </section>

        <section className={`${settingsUi.group} mt-3 empty:hidden`}>
          <Toggle
            label="Share Listening Activity to YouTube"
            detail="Songs you play here go to your YouTube Music history and shape its recommendations."
            checked={shareHistory}
            onChange={setShareHistory}
          />
          <CanvasToggle />
        </section>

        <DevicePairingSection
          desktop={effectiveDesktop}
          ytSignedIn={(yt.state === 'ready' && yt.auth.signedIn) || previewPairing}
          preview={previewPairing}
        />

        {desktop && <ScrobblingSection />}

        <h2 className={settingsUi.sectionHeader}>Apple Music Artwork</h2>
        <section className={settingsUi.group}>
          {!desktop && (
            <div className={settingsUi.integration}>
              <Glyph Icon={SiApplemusic} color="#fa2d48" />
              <span className={settingsUi.integrationName}>Extension Access</span>
              {present ? <AppleMusicIntegration /> : <span className={settingsUi.value}>Needs the extension</span>}
            </div>
          )}
          <AppleMusicToggles />
        </section>
        <p className={settingsUi.footer}>From Apple Music public pages. No Apple Music account or sign-in needed.</p>
      </div>
    </div>
  );
}
