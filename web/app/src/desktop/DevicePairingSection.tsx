import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { QrCode } from 'lucide-react';
import { useState } from 'react';
import { desktopApi, type DesktopSessionMeta } from '@/desktop/tauriBridge';
import { ytAuthQueryKey } from '@/extension/useYtAuth';
import { settingsUi } from '@/pages/settingsStyles';
import { useUi } from '@/state/ui';

const PREVIEW_META: DesktopSessionMeta = {
  persistence: 'temporary',
  source: 'pair_code',
  skipSignInPrompt: false,
};

interface DevicePairingSectionProps {
  desktop: boolean;
  ytSignedIn: boolean;
  preview?: boolean;
}

export function DevicePairingSection({
  desktop,
  ytSignedIn,
  preview = false,
}: DevicePairingSectionProps) {
  const qc = useQueryClient();
  const setQuickSignInOpen = useUi((s) => s.setQuickSignInOpen);
  const setPairMobileOpen = useUi((s) => s.setPairMobileOpen);
  const [previewMeta, setPreviewMeta] = useState<DesktopSessionMeta>(PREVIEW_META);

  const sessionMetaQuery = useQuery({
    queryKey: ['desktop', 'session-meta'],
    queryFn: () => desktopApi.authGetSessionMeta(),
    enabled: desktop && !preview,
    staleTime: 10_000,
  });

  const promoteMutation = useMutation({
    mutationFn: async () => {
      if (preview) {
        setPreviewMeta((prev) => ({ ...prev, persistence: 'persistent' }));
        return { ...previewMeta, persistence: 'persistent' as const };
      }
      return desktopApi.authPromoteTemporarySession();
    },
    onSuccess: (next) => {
      qc.setQueryData(['desktop', 'session-meta'], next);
      void qc.invalidateQueries({ queryKey: ytAuthQueryKey });
    },
  });

  if (!desktop) return null;

  const meta = preview ? previewMeta : sessionMetaQuery.data;
  const persistence = meta?.persistence ?? (ytSignedIn ? 'persistent' : 'signed_out');
  const isTemporary = persistence === 'temporary';

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>Device Sign-In &amp; Sharing</h2>
      <section className={settingsUi.group}>
        <div className={settingsUi.controlRow}>
          <div className={settingsUi.rowText}>
            <span>Session Persistence</span>
            <span className={settingsUi.rowDetail}>
              {isTemporary
                ? 'Temporary session active in memory only. Cleared when BitChord closes.'
                : persistence === 'persistent'
                  ? 'Saved encrypted on this PC across app restarts.'
                  : 'Signed out. Sign in with a 6-digit code, QR code, or Google.'}
            </span>
          </div>
          <span className={settingsUi.value}>
            {isTemporary && (
              <button
                type="button"
                className={settingsUi.inlineButton}
                disabled={promoteMutation.isPending}
                onClick={() => promoteMutation.mutate()}
              >
                {promoteMutation.isPending ? 'Saving...' : 'Keep me signed in (Save to PC)'}
              </button>
            )}
            <button
              type="button"
              className={settingsUi.inlineButton}
              onClick={() => setQuickSignInOpen(true)}
            >
              {ytSignedIn ? 'Sign-In Options' : 'Open Sign-In'}
            </button>
          </span>
        </div>

        {(ytSignedIn || preview) && (
          <div className={settingsUi.controlRow}>
            <div className={settingsUi.rowText}>
              <span>Share Login via QR or 6-Digit Code</span>
              <span className={settingsUi.rowDetail}>
                Show a single-use QR code and 6-character code to sign in another BitChord device on the same Wi-Fi.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setPairMobileOpen(true)}
              className="inline-flex min-h-[44px] flex-none items-center gap-2 rounded-pill bg-key-bg px-4 text-[13px] font-semibold text-white transition-opacity hover:opacity-90"
            >
              <QrCode size={15} aria-hidden="true" />
              <span>Show QR &amp; Code</span>
            </button>
          </div>
        )}
      </section>
      <p className={settingsUi.footer}>
        Wi-Fi sign-in transfers stay inside your local network and expire automatically after 3 minutes.
      </p>
    </>
  );
}
