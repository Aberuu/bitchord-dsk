pub mod cast;
pub mod discord;
pub mod mobile_pairing;
pub mod mobile_sync;
pub mod scrobble;
pub mod smtc;
pub mod updater;

pub use cast::{
    CastDevice, CastLoadRequest, CastProtocol, CastService, CastSessionState, CastSupportStatus,
};
pub use discord::{DiscordNowPlaying, DiscordPresenceOptions, DiscordService, DiscordState};
pub use mobile_pairing::{
    check_desktop_health, discover_pairing_peers, parse_pairing_qr, redeem_desktop_pairing,
    redeem_pairing_by_code, DesktopHealthSnapshot, DesktopPairingOfferView,
    DesktopPairingPayload, DiscoveredPairingPeer, MobilePairingService, PairedMobileRecord,
    PairingStatusView, ParsedPairingQr, RedeemCodeRequest, RedeemCodeResponse,
    PAIR_DISCOVERY_PORT,
};
pub use mobile_sync::{MobileNowPlaying, MobileSyncService, MobileSyncStatus};
pub use scrobble::{LastFmTokenAuth, ScrobbleConfigUpdate, ScrobbleService, ScrobbleState, ScrobbleTrack};
pub use smtc::{SmtcController, SmtcEventPayload, SmtcMetadata, SmtcPlayback};
