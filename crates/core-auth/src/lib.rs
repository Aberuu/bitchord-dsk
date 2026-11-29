pub mod prefs;
pub mod spotify;
pub mod vault;
pub mod watermark;
pub mod youtube;

use std::time::{SystemTime, UNIX_EPOCH};

pub use prefs::{DesktopPrefs, PairedDesktopConfig};
pub use spotify::SpotifyService;
pub use vault::{
    app_data_dir, set_app_data_dir_override, DesktopSessionPersistence, DiscordUser,
    EphemeralSessionOverlay, SecretVault, StoredAddonConfig, StoredAddonQualityOption,
    StoredSmbConfig, StoredWebDavConfig, VaultData,
};
pub use youtube::{
    extract_signing_secret_present, HttpResponsePayload, YouTubeAuthService, YtAuthState,
    YtFetchParams,
};

pub fn current_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
