use crate::auth_windows::{open_discord_login, open_spotify_login, open_youtube_login};
use crate::updater::{self, UpdateCheckResult, UpdaterPrefsPayload};
use crate::{shutdown_and_exit, tray, AppState};
use base64::Engine;
use core_auth::{
    app_data_dir, current_epoch_ms, DesktopSessionPersistence, StoredAddonConfig,
    StoredBitChordAccountSession, WindowStartupMode, YtAuthState, YtFetchParams,
};
use core_downloads::{DownloadRequest, DownloadedTrack, LocalTrack};
use core_integrations::{
    discover_pairing_peers, parse_pairing_qr, redeem_desktop_pairing, redeem_pairing_by_code,
    CastDevice, CastLoadRequest, CastSessionState, CastSupportStatus, DesktopPairingOfferView,
    DesktopPairingPayload, DiscordNowPlaying, DiscordPresenceOptions, LastFmTokenAuth,
    MobileNowPlaying, MobileSyncStatus, PairingStatusView, ParsedPairingQr, ScrobbleConfigUpdate,
    ScrobbleState, ScrobbleTrack, SmtcMetadata, SmtcPlayback, PAIR_DISCOVERY_PORT,
};
use core_lyrics::HttpRequestParams;
use core_playback::{
    AsioDriverCapabilities, AudioDeviceInfo, AudioSettings, NativePlaybackSnapshot,
};
use core_sources::{
    AddonHealthStatus, AddonProbeResult, BackupClientHealth, RemoteTrackItem, ResolvedSourceStream,
    SourceCandidateTrack, SourcesSnapshot, StreamQualityTier, YtdlpStatus,
};
use core_stats::{
    save_file_bytes, BackupSummary, ListeningSampleInput, PeerDeviceSummary, PeerSyncResult,
    ReplayPeriod, ReplaySummary,
};
use directories::UserDirs;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, State};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeCallResult {
    pub ok: bool,
    pub result: Option<Value>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

impl BridgeCallResult {
    fn success(value: Value) -> Self {
        Self {
            ok: true,
            result: Some(value),
            error_code: None,
            error_message: None,
        }
    }

    fn failure(code: &str, msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            result: None,
            error_code: Some(code.to_string()),
            error_message: Some(msg.into()),
        }
    }

    fn from_anyhow(err: anyhow::Error) -> Self {
        let msg = err.to_string();
        let code = if msg.starts_with("unauthenticated:") {
            "unauthenticated"
        } else if msg.starts_with("forbidden:") {
            "forbidden"
        } else {
            "network"
        };
        Self::failure(code, msg)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBootstrap {
    pub proxy_base_url: String,
    pub audio_tap_url: String,
    pub vibrancy_mode: String,
    pub minimize_to_tray: bool,
    pub window_startup_mode: WindowStartupMode,
    pub version: String,
    pub native_version: String,
    pub ota_version: Option<String>,
    pub platform: String,
    pub is_mobile: bool,
}

fn current_platform_name() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "windows"
    }
}

#[tauri::command]
pub fn get_desktop_bootstrap(state: State<'_, AppState>) -> DesktopBootstrap {
    let prefs = state.prefs.lock();
    DesktopBootstrap {
        proxy_base_url: state.proxy.base_url().to_string(),
        audio_tap_url: state.audio_tap_url.clone(),
        vibrancy_mode: state.vibrancy_mode.lock().clone(),
        minimize_to_tray: prefs.minimize_to_tray,
        window_startup_mode: prefs.window_startup_mode,
        version: state.ota.effective_version(env!("CARGO_PKG_VERSION")),
        native_version: env!("CARGO_PKG_VERSION").to_string(),
        ota_version: state.ota.ota_version(),
        platform: current_platform_name().to_string(),
        is_mobile: cfg!(any(target_os = "android", target_os = "ios")),
    }
}

#[tauri::command]
pub fn set_minimize_to_tray(
    enabled: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let snapshot = {
        let mut prefs = state.prefs.lock();
        prefs.minimize_to_tray = enabled;
        prefs.clone()
    };
    snapshot
        .save_to(&state.prefs_path)
        .map_err(|e| format!("Failed to persist tray preference: {e}"))?;
    tray::sync_tray(&app, enabled).map_err(|e| format!("Failed to sync system tray: {e}"))?;
    Ok(enabled)
}

#[tauri::command]
pub fn set_window_startup_mode(
    mode: WindowStartupMode,
    state: State<'_, AppState>,
) -> Result<WindowStartupMode, String> {
    let snapshot = {
        let mut prefs = state.prefs.lock();
        prefs.window_startup_mode = mode;
        prefs.clone()
    };
    snapshot
        .save_to(&state.prefs_path)
        .map_err(|e| format!("Failed to persist window startup mode: {e}"))?;
    Ok(mode)
}

#[tauri::command]
pub async fn bridge_call(
    method: String,
    params: Value,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BridgeCallResult, String> {
    let outcome = match method.as_str() {
        "ping" => BridgeCallResult::success(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "protocol": 1,
            "browser": "chromium",
            "capabilities": ["yt", "yt.auth", "yt.stats", "addon", "lyrics", "spotify", "discord"]
        })),
        "yt.fetch" => match serde_json::from_value::<YtFetchParams>(params) {
            Ok(req) => match state.yt_auth.yt_fetch(req).await {
                Ok(resp) => BridgeCallResult::success(serde_json::to_value(resp).unwrap_or(Value::Null)),
                Err(err) => BridgeCallResult::from_anyhow(err),
            },
            Err(err) => BridgeCallResult::failure("protocol", err.to_string()),
        },
        "yt.authState" => {
            let refresh = params.get("refresh").and_then(Value::as_bool).unwrap_or(false);
            let auth = state.yt_auth.auth_state(refresh).await;
            BridgeCallResult::success(serde_json::to_value(auth).unwrap_or(Value::Null))
        }
        "yt.selectChannel" => {
            let id = params.get("channelId").and_then(Value::as_str).unwrap_or("");
            match state.yt_auth.select_channel(id).await {
                Ok(auth) => {
                    let val = serde_json::to_value(&auth).unwrap_or(Value::Null);
                    let _ = app.emit("bridge://event", json!({ "event": "yt.authState", "data": val }));
                    BridgeCallResult::success(val)
                }
                Err(err) => BridgeCallResult::from_anyhow(err),
            }
        }
        "yt.setConnected" => {
            let connected = params.get("connected").and_then(Value::as_bool).unwrap_or(true);
            match state.yt_auth.set_connected(connected).await {
                Ok(auth) => {
                    let val = serde_json::to_value(&auth).unwrap_or(Value::Null);
                    let _ = app.emit("bridge://event", json!({ "event": "yt.authState", "data": val }));
                    BridgeCallResult::success(val)
                }
                Err(err) => BridgeCallResult::from_anyhow(err),
            }
        }
        "lyrics.fetch" => match serde_json::from_value::<HttpRequestParams>(params) {
            Ok(req) => match state.lyrics.fetch_lyrics(req).await {
                Ok(resp) => BridgeCallResult::success(serde_json::to_value(resp).unwrap_or(Value::Null)),
                Err(err) => BridgeCallResult::from_anyhow(err),
            },
            Err(err) => BridgeCallResult::failure("protocol", err.to_string()),
        },
        "lyrics.permissions" => {
            let origins = params
                .get("origins")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            BridgeCallResult::success(json!({ "granted": origins }))
        }
        "lyrics.requestPermissions" => BridgeCallResult::success(json!({})),
        "addon.fetch" => match serde_json::from_value::<HttpRequestParams>(params) {
            Ok(req) => match state.lyrics.fetch_addon(req).await {
                Ok(resp) => BridgeCallResult::success(serde_json::to_value(resp).unwrap_or(Value::Null)),
                Err(err) => BridgeCallResult::from_anyhow(err),
            },
            Err(err) => BridgeCallResult::failure("protocol", err.to_string()),
        },
        "spotify.authState" => {
            let refresh = params.get("refresh").and_then(Value::as_bool).unwrap_or(false);
            let auth = state.spotify.auth_state(refresh).await;
            BridgeCallResult::success(serde_json::to_value(auth).unwrap_or(Value::Null))
        }
        "spotify.setConnected" => {
            let connected = params.get("connected").and_then(Value::as_bool).unwrap_or(true);
            match state.spotify.set_connected(connected).await {
                Ok(auth) => {
                    let val = serde_json::to_value(&auth).unwrap_or(Value::Null);
                    let _ = app.emit("bridge://event", json!({ "event": "spotify.authState", "data": val }));
                    BridgeCallResult::success(val)
                }
                Err(err) => BridgeCallResult::from_anyhow(err),
            }
        }
        "spotify.signIn" => match open_spotify_login(&app) {
            Ok(()) => BridgeCallResult::success(json!({})),
            Err(err) => BridgeCallResult::failure("internal", err.to_string()),
        },
        "spotify.playlists" => {
            let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
            match state.spotify.playlists(offset).await {
                Ok(page) => BridgeCallResult::success(serde_json::to_value(page).unwrap_or(Value::Null)),
                Err(err) => BridgeCallResult::from_anyhow(err),
            }
        }
        "spotify.tracks" => {
            let pid = params.get("playlistId").and_then(Value::as_str).unwrap_or("");
            let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
            match state.spotify.tracks(pid, offset).await {
                Ok(page) => BridgeCallResult::success(serde_json::to_value(page).unwrap_or(Value::Null)),
                Err(err) => BridgeCallResult::from_anyhow(err),
            }
        }
        "spotify.playlist" => {
            let pid = params.get("playlistId").and_then(Value::as_str).unwrap_or("");
            match state.spotify.playlist_info(pid).await {
                Ok(info) => BridgeCallResult::success(serde_json::to_value(info).unwrap_or(Value::Null)),
                Err(err) => BridgeCallResult::from_anyhow(err),
            }
        }
        "spotify.searchTracks" => {
            let q = params.get("query").and_then(Value::as_str).unwrap_or("");
            match state.spotify.search_tracks(q).await {
                Ok(tracks) => BridgeCallResult::success(serde_json::to_value(tracks).unwrap_or(Value::Null)),
                Err(err) => BridgeCallResult::from_anyhow(err),
            }
        }
        "spotify.canvas" => {
            let tid = params.get("trackId").and_then(Value::as_str).unwrap_or("");
            match state.spotify.canvas(tid).await {
                Ok(url) => BridgeCallResult::success(json!({ "url": url })),
                Err(err) => BridgeCallResult::from_anyhow(err),
            }
        }
        "discord.state" => {
            BridgeCallResult::success(serde_json::to_value(state.discord.state()).unwrap_or(Value::Null))
        }
        "discord.connect" => match open_discord_login(&app) {
            Ok(()) => BridgeCallResult::success(json!({})),
            Err(err) => BridgeCallResult::failure("internal", err.to_string()),
        },
        "discord.disconnect" => match state.discord.disconnect() {
            Ok(st) => BridgeCallResult::success(serde_json::to_value(st).unwrap_or(Value::Null)),
            Err(err) => BridgeCallResult::failure("internal", err.to_string()),
        },
        "discord.setEnabled" => {
            let on = params.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            match state.discord.set_enabled(on) {
                Ok(st) => BridgeCallResult::success(serde_json::to_value(st).unwrap_or(Value::Null)),
                Err(err) => BridgeCallResult::failure("internal", err.to_string()),
            }
        }
        "discord.presence" => {
            #[derive(Deserialize)]
            struct PresenceParams {
                track: Option<DiscordNowPlaying>,
                options: DiscordPresenceOptions,
            }
            match serde_json::from_value::<PresenceParams>(params) {
                Ok(p) => match state.discord.set_presence(p.track, p.options).await {
                    Ok(()) => BridgeCallResult::success(json!({})),
                    Err(err) => BridgeCallResult::from_anyhow(err),
                },
                Err(err) => BridgeCallResult::failure("protocol", err.to_string()),
            }
        }
        other => BridgeCallResult::failure("unsupported", format!("Unknown bridge method: {other}")),
    };
    Ok(outcome)
}

#[tauri::command]
pub async fn open_yt_sign_in(keep_signed_in: Option<bool>, app: AppHandle) -> Result<(), String> {
    open_youtube_login(&app, keep_signed_in.unwrap_or(true)).map_err(|e| e.to_string())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YtExportedSession {
    pub cookie_header: String,
    pub selected_channel_id: Option<String>,
}

fn has_yt_signing_cookie(cookie_header: &str) -> bool {
    cookie_header.split(';').any(|part| {
        let Some((name, val)) = part.split_once('=') else {
            return false;
        };
        let n = name.trim();
        !val.trim().is_empty()
            && matches!(n, "SAPISID" | "__Secure-3PAPISID" | "__Secure-1PAPISID")
    })
}

#[tauri::command]
pub fn yt_export_session_payload(state: State<'_, AppState>) -> Option<YtExportedSession> {
    let snap = state.vault.snapshot();
    let cookie = snap
        .yt_cookie_header
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty() && has_yt_signing_cookie(c))?;
    Some(YtExportedSession {
        cookie_header: cookie,
        selected_channel_id: snap.yt_selected_channel_id,
    })
}

#[tauri::command]
pub async fn yt_import_session_payload(
    cookie_header: String,
    selected_channel_id: Option<String>,
    keep_signed_in: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<YtAuthState, String> {
    let trimmed = cookie_header.trim().to_string();
    if trimmed.is_empty() || !has_yt_signing_cookie(&trimmed) {
        return Err("Synced YouTube Music session is missing signing cookies.".to_string());
    }

    let prev_data = state.vault.snapshot();
    let prev_eph = state.vault.ephemeral_snapshot();

    state
        .yt_auth
        .save_session(
            Some(trimmed),
            selected_channel_id,
            keep_signed_in,
            "bitchord_cloud",
        )
        .map_err(|e| e.to_string())?;

    let auth = state.yt_auth.auth_state(true).await;
    if !auth.signed_in {
        state.vault.restore_ephemeral(prev_eph);
        if keep_signed_in {
            let _ = state.vault.update(|d| {
                d.yt_cookie_header = prev_data.yt_cookie_header;
                d.yt_connected = prev_data.yt_connected;
                d.yt_selected_channel_id = prev_data.yt_selected_channel_id;
            });
        }
        state.yt_auth.invalidate_cache();
        return Err(auth.problem.unwrap_or_else(|| {
            "Google rejected the synced YouTube Music session. Reconnect YouTube Music on this PC."
                .to_string()
        }));
    }

    let _ = app.emit("bridge://event", json!({ "event": "yt.authState", "data": auth }));
    let _ = app.emit("auth://session-meta-changed", json!({}));
    Ok(auth)
}

#[tauri::command]
pub async fn sign_out_yt(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.yt_auth.sign_out().map_err(|e| e.to_string())?;
    let auth = state.yt_auth.auth_state(false).await;
    let _ = app.emit("bridge://event", json!({ "event": "yt.authState", "data": auth }));
    let sp_auth = state.spotify.auth_state(false).await;
    let _ = app.emit(
        "bridge://event",
        json!({ "event": "spotify.authState", "data": sp_auth }),
    );
    let _ = app.emit("auth://session-meta-changed", json!({}));
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSessionMeta {
    pub persistence: DesktopSessionPersistence,
    pub source: Option<String>,
    pub skip_sign_in_prompt: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairSignInResult {
    pub auth: YtAuthState,
    pub persistence: DesktopSessionPersistence,
}

fn build_session_meta(state: &AppState) -> DesktopSessionMeta {
    DesktopSessionMeta {
        persistence: state.vault.session_persistence(),
        source: state.vault.ephemeral_source(),
        skip_sign_in_prompt: state.prefs.lock().skip_sign_in_prompt,
    }
}

#[tauri::command]
pub fn auth_get_session_meta(state: State<'_, AppState>) -> DesktopSessionMeta {
    build_session_meta(&state)
}

#[tauri::command]
pub fn auth_set_skip_sign_in_prompt(
    skip: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopSessionMeta, String> {
    let snapshot = {
        let mut prefs = state.prefs.lock();
        prefs.skip_sign_in_prompt = skip;
        prefs.clone()
    };
    snapshot
        .save_to(&state.prefs_path)
        .map_err(|e| format!("Failed to persist sign-in prompt setting: {e}"))?;
    let _ = app.emit("auth://session-meta-changed", json!({}));
    Ok(build_session_meta(&state))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BitChordAccountSessionView {
    pub session: Option<StoredBitChordAccountSession>,
    pub persistence: DesktopSessionPersistence,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceIdentity {
    pub device_id: String,
    pub device_name: String,
}

#[tauri::command]
pub fn bitchord_account_get_session(state: State<'_, AppState>) -> BitChordAccountSessionView {
    let (session, persistence) = state.vault.bitchord_account_session();
    BitChordAccountSessionView {
        session,
        persistence,
    }
}

#[tauri::command]
pub fn bitchord_account_save_session(
    session: StoredBitChordAccountSession,
    keep_signed_in: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BitChordAccountSessionView, String> {
    let persistence = state
        .vault
        .save_bitchord_account_session(session.clone(), keep_signed_in)
        .map_err(|e| format!("Failed to save BitChord session: {e}"))?;
    let view = BitChordAccountSessionView {
        session: Some(session),
        persistence,
    };
    let _ = app.emit("auth://bitchord-account-changed", &view);
    Ok(view)
}

#[tauri::command]
pub fn bitchord_account_promote_session(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BitChordAccountSessionView, String> {
    state
        .vault
        .promote_ephemeral_bitchord_account()
        .map_err(|e| format!("Failed to persist BitChord session: {e}"))?;
    let (session, persistence) = state.vault.bitchord_account_session();
    let view = BitChordAccountSessionView {
        session,
        persistence,
    };
    let _ = app.emit("auth://bitchord-account-changed", &view);
    Ok(view)
}

#[tauri::command]
pub fn bitchord_account_clear_session(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BitChordAccountSessionView, String> {
    state
        .vault
        .clear_bitchord_account_session()
        .map_err(|e| format!("Failed to clear BitChord session: {e}"))?;
    let view = BitChordAccountSessionView {
        session: None,
        persistence: DesktopSessionPersistence::SignedOut,
    };
    let _ = app.emit("auth://bitchord-account-changed", &view);
    Ok(view)
}

#[tauri::command]
pub fn get_device_identity(state: State<'_, AppState>) -> DeviceIdentity {
    DeviceIdentity {
        device_id: ensure_device_id(&state),
        device_name: desktop_device_name(),
    }
}

#[tauri::command]
pub fn auth_promote_temporary_session(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopSessionMeta, String> {
    state
        .vault
        .promote_ephemeral_to_persistent()
        .map_err(|e| format!("Failed to save temporary session: {e}"))?;
    let _ = app.emit("auth://session-meta-changed", json!({}));
    Ok(build_session_meta(&state))
}

async fn complete_paired_sign_in(
    decoded: DesktopPairingPayload,
    keep_signed_in: bool,
    source: &str,
    app: &AppHandle,
    state: &State<'_, AppState>,
) -> Result<PairSignInResult, String> {
    let prev_data = state.vault.snapshot();
    let prev_eph = state.vault.ephemeral_snapshot();

    state
        .yt_auth
        .save_session(
            Some(decoded.yt_cookie_header),
            decoded.yt_selected_channel_id,
            keep_signed_in,
            source,
        )
        .map_err(|e| e.to_string())?;
    if let Some(ref sp) = decoded.spotify_sp_dc {
        let _ = state.spotify.save_session(Some(sp.clone()), keep_signed_in);
    }

    let auth = state.yt_auth.auth_state(true).await;
    if !auth.signed_in {
        state.vault.restore_ephemeral(prev_eph);
        if keep_signed_in {
            let _ = state.vault.update(|d| {
                d.yt_cookie_header = prev_data.yt_cookie_header;
                d.yt_connected = prev_data.yt_connected;
                d.yt_selected_channel_id = prev_data.yt_selected_channel_id;
            });
        }
        state.yt_auth.invalidate_cache();
        return Err(auth
            .problem
            .unwrap_or_else(|| "YouTube rejected the transferred session.".to_string()));
    }

    let _ = app.emit("bridge://event", json!({ "event": "yt.authState", "data": auth }));
    if decoded.spotify_sp_dc.is_some() {
        let sp_auth = state.spotify.auth_state(true).await;
        let _ = app.emit(
            "bridge://event",
            json!({ "event": "spotify.authState", "data": sp_auth }),
        );
    }
    let _ = app.emit("auth://session-meta-changed", json!({}));

    Ok(PairSignInResult {
        auth,
        persistence: state.vault.session_persistence(),
    })
}

#[tauri::command]
pub async fn auth_sign_in_with_code(
    code: String,
    keep_signed_in: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<PairSignInResult, String> {
    let compact: String = code
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if compact.len() != 6 {
        return Err("Enter the full 6-character code from your other device.".to_string());
    }

    let peers = discover_pairing_peers(
        PAIR_DISCOVERY_PORT,
        std::time::Duration::from_millis(850),
    )
    .await;
    if peers.is_empty() {
        return Err("No signed-in BitChord device sharing a code was found on this Wi-Fi. Open Settings > Accounts > Show QR & Code on your other device first.".to_string());
    }

    let device_id = ensure_device_id(&state);
    let device_name = desktop_device_name();
    let mut last_err: Option<String> = None;

    for peer in peers {
        match redeem_pairing_by_code(
            &state.http,
            &peer.host,
            peer.port,
            &compact,
            &device_id,
            &device_name,
            "windows",
        )
        .await
        {
            Ok(payload) => {
                return complete_paired_sign_in(payload, keep_signed_in, "pair_code", &app, &state)
                    .await;
            }
            Err(err) => {
                last_err = Some(err.to_string());
            }
        }
    }

    Err(last_err.unwrap_or_else(|| "Incorrect pairing code or code expired.".to_string()))
}

#[tauri::command]
pub async fn auth_sign_in_with_qr(
    qr_uri: String,
    keep_signed_in: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<PairSignInResult, String> {
    let ParsedPairingQr::DesktopPair {
        host,
        port,
        offer_id,
        key_b64,
        code,
    } = parse_pairing_qr(&qr_uri).map_err(|e| e.to_string())?;

    let device_id = ensure_device_id(&state);
    let device_name = desktop_device_name();
    let payload = redeem_desktop_pairing(
        &state.http,
        &host,
        port,
        &offer_id,
        &key_b64,
        &code,
        &device_id,
        &device_name,
        "windows",
    )
    .await
    .map_err(|e| e.to_string())?;

    complete_paired_sign_in(payload, keep_signed_in, "pair_qr", &app, &state).await
}

#[tauri::command]
pub fn smtc_update_metadata(meta: SmtcMetadata, state: State<'_, AppState>) {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    state.mobile_sync.update_now_playing(Some(MobileNowPlaying {
        title: meta.title.clone(),
        artist: meta.artist.clone().unwrap_or_default(),
        album: meta.album.clone(),
        status: "playing".to_string(),
        updated_at_ms: now_ms,
    }));
    if let Some(smtc) = state.smtc.lock().as_ref() {
        smtc.update_metadata(meta);
    }
}

#[tauri::command]
pub fn smtc_update_playback(playback: SmtcPlayback, state: State<'_, AppState>) {
    if playback.status.eq_ignore_ascii_case("stopped") {
        state.mobile_sync.update_now_playing(None);
    }
    if let Some(smtc) = state.smtc.lock().as_ref() {
        smtc.update_playback(playback);
    }
}

#[tauri::command]
pub fn scrobble_get_state(state: State<'_, AppState>) -> ScrobbleState {
    state.scrobble.state()
}

#[tauri::command]
pub fn scrobble_update_config(
    update: ScrobbleConfigUpdate,
    state: State<'_, AppState>,
) -> Result<ScrobbleState, String> {
    state.scrobble.update_config(update).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn scrobble_disconnect_lastfm(state: State<'_, AppState>) -> Result<ScrobbleState, String> {
    state
        .scrobble
        .disconnect_lastfm()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scrobble_lastfm_start(state: State<'_, AppState>) -> Result<LastFmTokenAuth, String> {
    state
        .scrobble
        .lastfm_start_auth()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scrobble_lastfm_finish(
    token: String,
    state: State<'_, AppState>,
) -> Result<ScrobbleState, String> {
    state
        .scrobble
        .lastfm_finish_auth(&token)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scrobble_now_playing(
    track: ScrobbleTrack,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.scrobble.update_now_playing(track).await;
    Ok(())
}

#[tauri::command]
pub async fn scrobble_submit(
    track: ScrobbleTrack,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.scrobble.scrobble(track).await;
    Ok(())
}

#[tauri::command]
pub fn downloads_list(state: State<'_, AppState>) -> Result<Vec<DownloadedTrack>, String> {
    state.library.list_downloads().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn downloads_start(
    req: DownloadRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DownloadedTrack, String> {
    let h = app.clone();
    state
        .library
        .download_track(req, move |progress| {
            let _ = h.emit("downloads://progress", progress);
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn downloads_delete(video_id: String, state: State<'_, AppState>) -> Result<(), String> {
    state
        .library
        .delete_download(&video_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn downloads_media_url(video_id: String, state: State<'_, AppState>) -> Option<String> {
    let path = state.library.get_download_path(&video_id)?;
    Some(state.proxy.register_local_file(format!("dl-{video_id}"), path))
}

#[tauri::command]
pub fn local_list_folders(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    state
        .library
        .list_local_folders()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_add_folder(folder: String, state: State<'_, AppState>) -> Result<Vec<LocalTrack>, String> {
    state
        .library
        .add_local_folder(folder)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_remove_folder(folder: String, state: State<'_, AppState>) -> Result<(), String> {
    state
        .library
        .remove_local_folder(&folder)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_scan(state: State<'_, AppState>) -> Result<Vec<LocalTrack>, String> {
    state
        .library
        .scan_local_folders()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_list_tracks(state: State<'_, AppState>) -> Result<Vec<LocalTrack>, String> {
    state
        .library
        .list_local_tracks()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_media_url(id: String, state: State<'_, AppState>) -> Option<String> {
    let path = state.library.get_local_track_path(&id)?;
    Some(state.proxy.register_local_file(id.replace(':', "-"), path))
}

async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| format!("Audio background task failed: {e}"))
}

#[tauri::command]
pub async fn audio_list_devices(state: State<'_, AppState>) -> Result<Vec<AudioDeviceInfo>, String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.devices()).await
}

#[tauri::command]
pub async fn audio_snapshot(state: State<'_, AppState>) -> Result<NativePlaybackSnapshot, String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.snapshot()).await
}

#[tauri::command]
pub async fn audio_update_settings(
    settings: AudioSettings,
    state: State<'_, AppState>,
) -> Result<NativePlaybackSnapshot, String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.update_settings(settings)).await
}

#[tauri::command]
pub async fn audio_play_file(
    track_id: String,
    file_path: String,
    start_sec: Option<f64>,
    state: State<'_, AppState>,
) -> Result<NativePlaybackSnapshot, String> {
    let playback = state.playback.clone();
    let seq = playback.next_request_seq();
    let offset = start_sec.unwrap_or(0.0);
    run_blocking(move || playback.play_local_file_guarded(track_id, PathBuf::from(file_path), offset, Some(seq)))
        .await?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn audio_queue_gapless_next(
    track_id: String,
    file_path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.queue_gapless_next(track_id, PathBuf::from(file_path)))
        .await?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn audio_pause(state: State<'_, AppState>) {
    state.playback.pause();
}

#[tauri::command]
pub fn audio_resume(state: State<'_, AppState>) {
    state.playback.resume();
}

#[tauri::command]
pub async fn audio_stop(state: State<'_, AppState>) -> Result<(), String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.stop()).await
}

#[tauri::command]
pub fn audio_seek(seconds: f64, state: State<'_, AppState>) {
    state.playback.seek(seconds);
}

#[tauri::command]
pub fn audio_set_volume(volume: f32, muted: bool, state: State<'_, AppState>) {
    state.playback.set_volume(volume, muted);
}

#[tauri::command]
pub async fn audio_start_tap(state: State<'_, AppState>) -> Result<NativePlaybackSnapshot, String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.start_tap_mode())
        .await?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn audio_stop_tap(state: State<'_, AppState>) -> Result<NativePlaybackSnapshot, String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.stop_tap_mode()).await
}

#[tauri::command]
pub fn audio_flush_tap(state: State<'_, AppState>) {
    state.playback.flush_tap();
}

#[tauri::command]
pub async fn audio_probe_asio_driver(
    device_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<AsioDriverCapabilities, String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.probe_asio(device_id.as_deref()))
        .await?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn audio_open_asio_control_panel(
    device_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let playback = state.playback.clone();
    run_blocking(move || playback.open_asio_control_panel(device_id.as_deref()))
        .await?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn updater_get_prefs(state: State<'_, AppState>) -> UpdaterPrefsPayload {
    UpdaterPrefsPayload::from(&*state.prefs.lock())
}

#[tauri::command]
pub fn updater_set_prefs(
    auto_check_updates: Option<bool>,
    auto_download_updates: Option<bool>,
    update_feed_url: Option<String>,
    skipped_version: Option<String>,
    state: State<'_, AppState>,
) -> Result<UpdaterPrefsPayload, String> {
    let snapshot = {
        let mut prefs = state.prefs.lock();
        if let Some(v) = auto_check_updates {
            prefs.auto_check_updates = v;
        }
        if let Some(v) = auto_download_updates {
            prefs.auto_download_updates = v;
        }
        if let Some(feed) = update_feed_url {
            let trimmed = feed.trim();
            prefs.update_feed_url = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
        if let Some(ver) = skipped_version {
            let trimmed = ver.trim();
            prefs.skipped_version = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
        prefs.clone()
    };
    snapshot
        .save_to(&state.prefs_path)
        .map_err(|e| format!("Failed to save updater preferences: {e}"))?;
    Ok(UpdaterPrefsPayload::from(&snapshot))
}

#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateCheckResult, String> {
    let current = state.ota.effective_version(env!("CARGO_PKG_VERSION"));
    let feed_url = state.prefs.lock().update_feed_url.clone();

    #[cfg(feature = "updater")]
    {
        if feed_url.is_none() {
            use tauri_plugin_updater::UpdaterExt;
            if let Ok(tauri_updater) = app.updater() {
                if let Ok(Some(update)) = tauri_updater.check().await {
                    let single = vec![updater::ReleaseItem {
                        tag_name: update.version.clone(),
                        draft: false,
                        prerelease: update.version.contains('-'),
                        html_url: Some(updater::DEFAULT_RELEASE_PAGE_URL.into()),
                        body: update.body.clone(),
                        assets: Vec::new(),
                    }];
                    let mut evaluated = updater::evaluate_releases(&current, &single, None);
                    evaluated.max_major_patch_lag = updater::MAX_MAJOR_PATCH_LAG;
                    return Ok(evaluated);
                }
            }
        }
    }

    let _ = app;
    Ok(updater::fetch_releases_and_evaluate_with_ota(
        &state.http,
        &current,
        feed_url.as_deref(),
        Some(env!("BITCHORD_NATIVE_HASH")),
    )
    .await)
}

#[tauri::command]
pub async fn download_update(
    installer_url: Option<String>,
    file_name: Option<String>,
    expected_sha256: Option<String>,
    update_kind: Option<String>,
    target_version: Option<String>,
    web_bundle_url: Option<String>,
    web_bundle_sha256: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let http = state.http.clone();
    let app_progress = app.clone();

    if update_kind.as_deref() == Some("web") {
        let url = web_bundle_url.ok_or_else(|| "Missing web bundle URL".to_string())?;
        let ver = target_version.ok_or_else(|| "Missing target OTA version".to_string())?;
        let dir = updater::download_and_extract_web_bundle(
            &http,
            &url,
            &ver,
            web_bundle_sha256.as_deref(),
            move |progress| {
                let _ = app_progress.emit("updater://progress", &progress);
            },
        )
        .await
        .map_err(|e| e.to_string())?;
        state
            .ota
            .activate(
                &ver,
                env!("CARGO_PKG_VERSION"),
                env!("BITCHORD_NATIVE_HASH"),
                dir.clone(),
            )
            .map_err(|e| e.to_string())?;
        return Ok(dir.to_string_lossy().to_string());
    }

    let url = installer_url.ok_or_else(|| "Missing installer URL".to_string())?;
    let path = updater::download_installer(
        &http,
        &url,
        file_name.as_deref(),
        expected_sha256.as_deref(),
        move |progress| {
            let _ = app_progress.emit("updater://progress", &progress);
        },
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn schedule_install_on_exit(downloaded_path: String) -> Result<(), String> {
    updater::save_pending_install(&PathBuf::from(&downloaded_path)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_scheduled_install() -> Result<(), String> {
    updater::clear_pending_install().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ota_mark_healthy(state: State<'_, AppState>) -> Result<(), String> {
    state.ota.mark_healthy().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn install_update(downloaded_path: String, app: AppHandle) -> Result<(), String> {
    let path = PathBuf::from(&downloaded_path);
    let _ = app.emit(
        "updater://progress",
        &updater::UpdateDownloadProgress {
            received_bytes: 0,
            total_bytes: None,
            phase: "applying".into(),
            message: Some("Installing update and restarting BitChord...".into()),
        },
    );
    updater::apply_downloaded_update(&path).map_err(|e| e.to_string())?;
    let exit_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(450)).await;
        shutdown_and_exit(&exit_handle).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn exit_app(app: AppHandle) -> Result<(), String> {
    let exit_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        shutdown_and_exit(&exit_handle).await;
    });
    Ok(())
}

#[tauri::command]
pub fn stats_record_sample(
    sample: ListeningSampleInput,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let counts = sample.counts_as_play;
    state
        .stats
        .record_sample(sample)
        .map_err(|e| e.to_string())?;
    if counts {
        let _ = app.emit("stats://updated", json!({}));
    }
    Ok(())
}

#[tauri::command]
pub fn stats_flush(state: State<'_, AppState>) -> Result<(), String> {
    state.stats.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn stats_get_summary(
    period: ReplayPeriod,
    state: State<'_, AppState>,
) -> Result<ReplaySummary, String> {
    state.stats.summary(period).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn stats_export_backup(state: State<'_, AppState>) -> Result<String, String> {
    state.stats.export_backup_json().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn stats_export_combined_backup(state: State<'_, AppState>) -> Result<String, String> {
    state
        .stats
        .export_combined_backup_json()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn stats_import_backup(
    raw_json: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BackupSummary, String> {
    let summary = state
        .stats
        .import_backup_json(&raw_json)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("stats://updated", json!({}));
    Ok(summary)
}

#[tauri::command]
pub fn stats_merge_peer_backup(
    raw_json: String,
    device_id: Option<String>,
    device_name: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<PeerSyncResult, String> {
    let summary = state
        .stats
        .merge_peer_backup_json(device_id.as_deref(), device_name.as_deref(), &raw_json)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("stats://updated", json!({}));
    let _ = app.emit("mobile-sync://updated", &summary);
    Ok(summary)
}

#[tauri::command]
pub fn stats_list_synced_peers(state: State<'_, AppState>) -> Vec<PeerDeviceSummary> {
    state.stats.list_synced_peers()
}

#[tauri::command]
pub fn stats_remove_synced_peer(
    device_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let removed = state
        .stats
        .remove_synced_peer(&device_id)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("stats://updated", json!({}));
    Ok(removed)
}

#[tauri::command]
pub fn mobile_sync_status(state: State<'_, AppState>) -> MobileSyncStatus {
    state.mobile_sync.status()
}

#[tauri::command]
pub async fn mobile_sync_start_server(
    state: State<'_, AppState>,
) -> Result<MobileSyncStatus, String> {
    let preferred_port = state.prefs.lock().mobile_sync_port;
    let status = state
        .mobile_sync
        .start(preferred_port)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(bound_port) = status.port {
        let snapshot = {
            let mut prefs = state.prefs.lock();
            if prefs.mobile_sync_port != Some(bound_port) {
                prefs.mobile_sync_port = Some(bound_port);
                Some(prefs.clone())
            } else {
                None
            }
        };
        if let Some(snap) = snapshot {
            let _ = snap.save_to(&state.prefs_path);
        }
    }
    Ok(status)
}

#[tauri::command]
pub fn mobile_sync_stop_server(state: State<'_, AppState>) -> MobileSyncStatus {
    state.mobile_sync.stop()
}

#[tauri::command]
pub fn mobile_sync_rotate_pin(state: State<'_, AppState>) -> MobileSyncStatus {
    state.mobile_sync.rotate_pin()
}

fn desktop_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "BitChord Desktop".to_string())
}

fn ensure_device_id(state: &AppState) -> String {
    let mut prefs = state.prefs.lock();
    if let Some(ref existing) = prefs.device_id {
        if !existing.trim().is_empty() {
            return existing.clone();
        }
    }
    let generated = uuid::Uuid::new_v4().to_string();
    prefs.device_id = Some(generated.clone());
    let _ = prefs.save_to(&state.prefs_path);
    generated
}

#[tauri::command]
pub async fn pairing_start_desktop_qr(
    include_spotify: bool,
    state: State<'_, AppState>,
) -> Result<DesktopPairingOfferView, String> {
    let snap = state.vault.snapshot();
    let yt_cookie = snap
        .yt_cookie_header
        .filter(|c| !c.trim().is_empty())
        .ok_or_else(|| {
            "Sign in to YouTube Music on Desktop first before pairing a mobile device.".to_string()
        })?;

    let sync_status = mobile_sync_start_server(state.clone()).await?;
    let lan_ip = sync_status
        .local_ip
        .clone()
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let port = sync_status
        .port
        .ok_or_else(|| "Unable to bind local Wi-Fi pairing port.".to_string())?;
    let lan_url = sync_status
        .party_server_url
        .clone()
        .unwrap_or_else(|| format!("http://{lan_ip}:{port}"));

    let desktop_id = ensure_device_id(&state);
    let desktop_name = desktop_device_name();
    let spotify_sp_dc = if include_spotify {
        snap.spotify_sp_dc.filter(|s| !s.trim().is_empty())
    } else {
        None
    };

    let payload = DesktopPairingPayload {
        v: 1,
        yt_cookie_header: yt_cookie,
        yt_selected_channel_id: snap.yt_selected_channel_id,
        spotify_sp_dc: spotify_sp_dc.clone(),
        desktop_id,
        desktop_name,
        desktop_version: env!("CARGO_PKG_VERSION").to_string(),
        lan_url,
        sync_pin: sync_status.sync_pin,
        capabilities: vec![
            "auth".to_string(),
            "lan-sync".to_string(),
            "party".to_string(),
        ],
        issued_at_ms: current_epoch_ms(),
    };

    state
        .mobile_sync
        .pairing()
        .create_offer(&payload, &lan_ip, port, spotify_sp_dc.is_some())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pairing_stop_desktop_qr(state: State<'_, AppState>) -> PairingStatusView {
    state.mobile_sync.pairing().stop()
}

#[tauri::command]
pub fn pairing_status(state: State<'_, AppState>) -> PairingStatusView {
    state.mobile_sync.pairing().status()
}

#[tauri::command]
pub fn replay_save_file(file_name: String, base64_bytes: String) -> Result<String, String> {
    let safe_name = file_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect::<String>();
    let target_dir = UserDirs::new()
        .and_then(|u| u.download_dir().map(PathBuf::from))
        .or_else(|| app_data_dir().ok())
        .ok_or_else(|| "Could not locate Downloads directory".to_string())?;
    let path = target_dir.join(if safe_name.is_empty() {
        "bitchord-export.bin".to_string()
    } else {
        safe_name
    });
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_bytes.trim())
        .map_err(|e| format!("Invalid export data: {e}"))?;
    save_file_bytes(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn get_watermark_status() -> Result<core_auth::watermark::EmbeddedWatermarkStatus, String> {
    let status = core_auth::watermark::verify_embedded_watermark();
    if status.integrity_valid {
        Ok(status)
    } else {
        Err("Embedded watermark integrity check failed".to_string())
    }
}

#[tauri::command]
pub fn cast_support_status(state: State<'_, AppState>) -> CastSupportStatus {
    state.cast.support_status()
}

#[tauri::command]
pub fn cast_get_state(state: State<'_, AppState>) -> CastSessionState {
    state.cast.session_state()
}

#[tauri::command]
pub async fn cast_discover(
    timeout_ms: Option<u64>,
    state: State<'_, AppState>,
) -> Result<Vec<CastDevice>, String> {
    Ok(state.cast.discover(timeout_ms).await)
}

fn mime_for_audio_path(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("flac") => "audio/flac",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("webm") | Some("opus") => "audio/webm",
        _ => "audio/mp4",
    }
}

#[tauri::command]
pub async fn cast_load_media(
    mut request: CastLoadRequest,
    state: State<'_, AppState>,
) -> Result<CastSessionState, String> {
    if request.local_file_path.is_none() && request.stream_url.is_none() {
        let local_or_dl = if request.track_id.starts_with("local:") {
            state.library.get_local_track_path(&request.track_id)
        } else {
            state.library.get_download_path(&request.track_id)
        };
        if let Some(path) = local_or_dl {
            request.mime_type = mime_for_audio_path(&path).to_string();
            request.local_file_path = Some(path.to_string_lossy().into_owned());
        }
    }
    state
        .cast
        .load_media(request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cast_play(state: State<'_, AppState>) -> Result<(), String> {
    state.cast.play().await;
    Ok(())
}

#[tauri::command]
pub async fn cast_pause(state: State<'_, AppState>) -> Result<(), String> {
    state.cast.pause().await;
    Ok(())
}

#[tauri::command]
pub async fn cast_seek(seconds: f64, state: State<'_, AppState>) -> Result<(), String> {
    state.cast.seek(seconds).await;
    Ok(())
}

#[tauri::command]
pub async fn cast_set_volume(volume: f32, state: State<'_, AppState>) -> Result<(), String> {
    state.cast.set_volume(volume).await;
    Ok(())
}

#[tauri::command]
pub async fn cast_disconnect(state: State<'_, AppState>) -> Result<(), String> {
    state.cast.disconnect().await;
    Ok(())
}

#[tauri::command]
pub fn cast_open_windows_cast() -> Result<(), String> {
    core_integrations::cast::open_windows_cast_flyout().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cast_open_windows_cast_settings() -> Result<(), String> {
    core_integrations::cast::open_windows_cast_settings().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_devtools_window(app: AppHandle) {
    #[cfg(debug_assertions)]
    {
        use tauri::Manager;
        if let Some(w) = app.get_webview_window("main") {
            w.open_devtools();
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = app;
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredSourceStreamPayload {
    pub proxy_url: String,
    pub proxy_key: String,
    pub stream: ResolvedSourceStream,
}

fn stable_proxy_key(prefix: &str, raw: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in raw.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{prefix}-{hash:016x}")
}

#[tauri::command]
pub fn sources_get_state(state: State<'_, AppState>) -> SourcesSnapshot {
    state.sources.snapshot()
}

#[tauri::command]
pub fn sources_set_addons(
    addons: Vec<StoredAddonConfig>,
    state: State<'_, AppState>,
) -> Result<SourcesSnapshot, String> {
    state.sources.set_addons(addons).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sources_set_jiosaavn(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<SourcesSnapshot, String> {
    state
        .sources
        .set_jiosaavn_enabled(enabled)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sources_set_backup_fallback(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<SourcesSnapshot, String> {
    state
        .sources
        .set_backup_fallback_enabled(enabled)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sources_related_backup(
    source_id: String,
    track_id: String,
    title: String,
    artist: String,
    state: State<'_, AppState>,
) -> Result<Vec<SourceCandidateTrack>, String> {
    Ok(state
        .sources
        .related_backup(&source_id, &track_id, &title, &artist)
        .await)
}

#[tauri::command]
pub async fn sources_probe_backups(
    state: State<'_, AppState>,
) -> Result<Vec<BackupClientHealth>, String> {
    Ok(state.sources.probe_backup_clients().await)
}

#[tauri::command]
pub async fn sources_ytdlp_status(state: State<'_, AppState>) -> Result<YtdlpStatus, String> {
    Ok(state.sources.ytdlp_status().await)
}

#[tauri::command]
pub async fn sources_ytdlp_install(state: State<'_, AppState>) -> Result<YtdlpStatus, String> {
    state.sources.ytdlp_install().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sources_resolve_ytdlp_video(
    video_id: String,
    state: State<'_, AppState>,
) -> Result<RegisteredSourceStreamPayload, String> {
    let stream = state
        .sources
        .resolve_ytdlp_video(&video_id, true)
        .await
        .map_err(|e| e.to_string())?;
    let content_type_hint = stream.mime_type.clone().or_else(|| match stream.transport.as_deref() {
        Some("dash") => Some("application/dash+xml".to_string()),
        Some("hls") => Some("application/vnd.apple.mpegurl".to_string()),
        _ => None,
    });
    let proxy_key = stable_proxy_key("src", &format!("{}:{}:{}", stream.source_id, stream.track_id, stream.url));
    let proxy_url = state.proxy.register_http_target(
        proxy_key.clone(),
        stream.url.clone(),
        stream.headers.clone(),
        content_type_hint,
    );
    Ok(RegisteredSourceStreamPayload {
        proxy_url,
        proxy_key,
        stream,
    })
}

#[tauri::command]
pub async fn yt_potoken_warm(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    state.potoken.warm(&app).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn yt_potoken_mint(
    content_binding: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state
        .potoken
        .mint(&app, &content_binding)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn yt_potoken_invalidate(app: AppHandle, state: State<'_, AppState>) {
    state.potoken.invalidate(&app);
}

#[tauri::command]
pub fn sources_set_tolerance(
    seconds: u8,
    state: State<'_, AppState>,
) -> Result<SourcesSnapshot, String> {
    state
        .sources
        .set_tolerance_sec(seconds)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sources_identify_addon(
    url: String,
    existing_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<AddonProbeResult, String> {
    state
        .sources
        .identify_addon(url, existing_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sources_probe_addon(
    addon_id: String,
    state: State<'_, AppState>,
) -> Result<AddonHealthStatus, String> {
    state
        .sources
        .probe_addon_by_id(&addon_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sources_search_source(
    source_id: String,
    query: String,
    title: Option<String>,
    artist: Option<String>,
    quality_tier: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<SourceCandidateTrack>, String> {
    let tier = StreamQualityTier::from_streaming_quality(quality_tier.as_deref());
    state
        .sources
        .search_source(&source_id, &query, title.as_deref(), artist.as_deref(), tier)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sources_resolve_candidate(
    candidate: SourceCandidateTrack,
    quality_tier: Option<String>,
    state: State<'_, AppState>,
) -> Result<RegisteredSourceStreamPayload, String> {
    let tier = StreamQualityTier::from_streaming_quality(quality_tier.as_deref());
    let stream = state
        .sources
        .resolve_candidate_stream(&candidate, tier)
        .await
        .map_err(|e| e.to_string())?;
    let content_type_hint = stream.mime_type.clone().or_else(|| match stream.transport.as_deref() {
        Some("dash") => Some("application/dash+xml".to_string()),
        Some("hls") => Some("application/vnd.apple.mpegurl".to_string()),
        _ => None,
    });
    let proxy_key = stable_proxy_key("src", &format!("{}:{}:{}", stream.source_id, stream.track_id, stream.url));
    let proxy_url = state.proxy.register_http_target(
        proxy_key.clone(),
        stream.url.clone(),
        stream.headers.clone(),
        content_type_hint,
    );
    Ok(RegisteredSourceStreamPayload {
        proxy_url,
        proxy_key,
        stream,
    })
}

#[tauri::command]
pub fn sources_clear_addon_caches(state: State<'_, AppState>) {
    state.sources.clear_addon_caches();
}

#[tauri::command]
pub async fn webdav_test(
    url: String,
    username: String,
    password: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .sources
        .test_webdav(&url, &username, password.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn webdav_save(
    url: String,
    username: String,
    password: Option<String>,
    state: State<'_, AppState>,
) -> Result<SourcesSnapshot, String> {
    state
        .sources
        .save_webdav(url, username, password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn webdav_disconnect(state: State<'_, AppState>) -> Result<SourcesSnapshot, String> {
    state.sources.disconnect_webdav().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn webdav_list_tracks(state: State<'_, AppState>) -> Result<Vec<RemoteTrackItem>, String> {
    let (mut items, auth) = state
        .sources
        .list_webdav_tracks()
        .await
        .map_err(|e| e.to_string())?;
    let mut headers = std::collections::HashMap::new();
    if let Some(auth_header) = auth {
        headers.insert("Authorization".to_string(), auth_header);
    }
    for item in &mut items {
        let key = stable_proxy_key("dav", &item.id);
        let mime_hint = core_sources::model::extension_lower(&item.file_name)
            .map(|ext| match ext.as_str() {
                "flac" => "audio/flac",
                "wav" => "audio/wav",
                "mp3" => "audio/mpeg",
                "ogg" => "audio/ogg",
                "opus" | "webm" => "audio/webm",
                _ => "audio/mp4",
            }.to_string());
        item.proxy_key = key.clone();
        item.stream_proxy_url = state.proxy.register_http_target(
            key,
            item.rel_path.clone(),
            headers.clone(),
            mime_hint,
        );
        if let Some(ref art_url) = item.artwork_proxy_url {
            let art_key = stable_proxy_key("davart", art_url);
            item.artwork_proxy_url = Some(state.proxy.register_http_target(
                art_key,
                art_url.clone(),
                headers.clone(),
                None,
            ));
        }
    }
    Ok(items)
}

#[tauri::command]
pub async fn smb_test(
    host: String,
    share: String,
    base_path: String,
    username: String,
    password: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .sources
        .test_smb(&host, &share, &base_path, &username, password.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn smb_save(
    host: String,
    share: String,
    base_path: String,
    username: String,
    password: Option<String>,
    state: State<'_, AppState>,
) -> Result<SourcesSnapshot, String> {
    state
        .sources
        .save_smb(host, share, base_path, username, password)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn smb_disconnect(state: State<'_, AppState>) -> Result<SourcesSnapshot, String> {
    state.sources.disconnect_smb().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn smb_list_tracks(state: State<'_, AppState>) -> Result<Vec<RemoteTrackItem>, String> {
    let (mut items, _) = state
        .sources
        .list_smb_tracks()
        .await
        .map_err(|e| e.to_string())?;
    for item in &mut items {
        let key = stable_proxy_key("smb", &item.id);
        item.proxy_key = key.clone();
        item.stream_proxy_url = state.proxy.register_smb_target(key, item.rel_path.clone());
        if let Some(ref art_path) = item.artwork_proxy_url {
            let art_key = stable_proxy_key("smbart", art_path);
            item.artwork_proxy_url = Some(state.proxy.register_smb_target(art_key, art_path.clone()));
        }
    }
    Ok(items)
}

#[tauri::command]
pub async fn audio_play_remote_source(
    track_id: String,
    proxy_key: String,
    ext: Option<String>,
    start_sec: Option<f64>,
    state: State<'_, AppState>,
) -> Result<NativePlaybackSnapshot, String> {
    const MAX_NATIVE_REMOTE_BYTES: u64 = 256 * 1024 * 1024;
    let seq = state.playback.next_request_seq();
    let offset = start_sec.unwrap_or(0.0);

    if let Some(http_target) = state.proxy.get_http_target(&proxy_key) {
        let bytes = state
            .sources
            .fetch_http_bytes(&http_target.url, &http_target.headers)
            .await
            .map_err(|e| e.to_string())?;
        if state.playback.current_request_seq() != seq {
            return Err("SupersededError".to_string());
        }
        let hint_ext = ext.or_else(|| core_sources::model::extension_lower(&http_target.url));
        let playback = state.playback.clone();
        return run_blocking(move || {
            playback.play_encoded_bytes_guarded(track_id, bytes, hint_ext.as_deref(), offset, Some(seq))
        })
        .await?
        .map_err(|e| e.to_string());
    }
    if let Some(smb_target) = state.proxy.get_smb_target(&proxy_key) {
        let cfg = state
            .sources
            .smb_config()
            .ok_or_else(|| "SMB is not configured".to_string())?;
        let bytes = core_sources::smb::read_smb_all_capped(
            &cfg,
            &smb_target.rel_path,
            MAX_NATIVE_REMOTE_BYTES,
        )
        .await
        .map_err(|e| e.to_string())?;
        if state.playback.current_request_seq() != seq {
            return Err("SupersededError".to_string());
        }
        let hint_ext = ext.or_else(|| core_sources::model::extension_lower(&smb_target.rel_path));
        let playback = state.playback.clone();
        return run_blocking(move || {
            playback.play_encoded_bytes_guarded(track_id, bytes, hint_ext.as_deref(), offset, Some(seq))
        })
        .await?
        .map_err(|e| e.to_string());
    }
    Err(format!("Remote source handle '{}' expired or not found", proxy_key))
}
