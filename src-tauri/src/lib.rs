mod auth_windows;
mod commands;
mod ota_assets;
mod potoken_window;
mod tray;
pub mod updater;
mod window_state;

use core_auth::{DesktopPrefs, SecretVault, SpotifyService, YouTubeAuthService};
use core_downloads::LibraryStore;
use core_integrations::{
    CastService, DiscordService, MobileSyncService, ScrobbleService, SmtcController,
};
use core_lyrics::LyricsProxy;
use core_playback::{AudioHotplugWatcher, AudioTapServer, NativeAudioEngine};
use core_sources::SourcesService;
use core_stats::ListeningStatsStore;
use core_youtube::LoopbackProxy;
use parking_lot::Mutex;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tracing_subscriber::EnvFilter;

pub const WEBVIEW_ADDITIONAL_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,HardwareMediaKeyHandling --autoplay-policy=no-user-gesture-required";

pub struct AppState {
    pub vault: Arc<SecretVault>,
    pub yt_auth: Arc<YouTubeAuthService>,
    pub spotify: Arc<SpotifyService>,
    pub lyrics: Arc<LyricsProxy>,
    pub proxy: Arc<LoopbackProxy>,
    pub potoken: Arc<potoken_window::PoTokenService>,
    pub sources: Arc<SourcesService>,
    pub discord: Arc<DiscordService>,
    pub scrobble: Arc<ScrobbleService>,
    pub library: Arc<LibraryStore>,
    pub stats: Arc<ListeningStatsStore>,
    pub playback: Arc<NativeAudioEngine>,
    pub cast: Arc<CastService>,
    pub mobile_sync: Arc<MobileSyncService>,
    pub audio_tap_url: String,
    pub _audio_hotplug: AudioHotplugWatcher,
    pub smtc: Mutex<Option<SmtcController>>,
    pub vibrancy_mode: Mutex<String>,
    pub prefs: Mutex<DesktopPrefs>,
    pub prefs_path: PathBuf,
    pub window_state_ready: Arc<AtomicBool>,
    pub window_save_seq: Arc<AtomicU64>,
    pub http: reqwest::Client,
    pub ota: ota_assets::OtaRuntime,
}

pub async fn shutdown_and_exit(app: &AppHandle) {
    let _ = app.remove_tray_by_id(tray::TRAY_ID);
    if let Some(state) = app.try_state::<AppState>() {
        if let Some(webview) = app.get_webview_window("main") {
            window_state::capture_and_flush_now(&webview, &state);
        }
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(1200),
            state.cast.disconnect(),
        )
        .await;
        let _ = state.stats.flush();
        state.mobile_sync.stop();
        state.discord.shutdown();
        state.vault.clear_ephemeral_auth();
        state.vault.clear_ephemeral_bitchord_account();
        state.potoken.shutdown(app);
        state.playback.stop();
    }
    if let Some(pending) = updater::take_pending_install() {
        if let Err(err) = updater::apply_downloaded_update_opts(&pending, false) {
            tracing::warn!("Scheduled exit update failed to start: {err}");
        }
    }
    app.exit(0);
}

#[cfg(target_os = "windows")]
fn set_windows_app_user_model_id() {
    #[link(name = "shell32")]
    extern "system" {
        fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
    }
    let wide: Vec<u16> = "in.bitchord.desktop\0".encode_utf16().collect();
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
}

pub fn run() {
    #[cfg(target_os = "windows")]
    set_windows_app_user_model_id();

    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse().unwrap()))
        .init();

    let wm = core_auth::watermark::verify_embedded_watermark();
    if !wm.integrity_valid {
        tracing::warn!("Embedded attribution watermark integrity check failed");
    } else {
        tracing::debug!("Verified attribution watermark for {}", wm.author);
    }

    let http = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36")
        .connect_timeout(std::time::Duration::from_secs(12))
        .tcp_keepalive(std::time::Duration::from_secs(30))
        .pool_idle_timeout(std::time::Duration::from_secs(45))
        .build()
        .expect("build reqwest client");

    let vault = Arc::new(SecretVault::open_default().expect("open secret vault"));
    let yt_auth = Arc::new(YouTubeAuthService::new(Arc::clone(&vault), http.clone()));
    let spotify = Arc::new(SpotifyService::new(Arc::clone(&vault), http.clone()));
    let lyrics = Arc::new(LyricsProxy::new(http.clone()));
    let sources = Arc::new(SourcesService::new(Arc::clone(&vault), http.clone()));
    let scrobble = Arc::new(ScrobbleService::new(Arc::clone(&vault), http.clone()));
    let library = Arc::new(LibraryStore::open_default(http.clone()).expect("open library database"));
    let stats = Arc::new(ListeningStatsStore::open_default().expect("open listening stats store"));
    let ota = ota_assets::OtaRuntime::load_on_startup(
        env!("CARGO_PKG_VERSION"),
        env!("BITCHORD_NATIVE_HASH"),
    );
    let ota_for_state = ota.clone();
    let ota_for_assets = ota;

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::reveal_main_window(app);
        }));

    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .setup(move |app| {
            let proxy = tauri::async_runtime::block_on(LoopbackProxy::start(http.clone()))
                .expect("start loopback HTTP proxy");
            let smb_sources = Arc::clone(&sources);
            proxy.set_smb_reader(Arc::new(move |rel_path, start, end| {
                let svc = Arc::clone(&smb_sources);
                Box::pin(async move {
                    let cfg = svc
                        .smb_config()
                        .ok_or_else(|| anyhow::anyhow!("SMB is not configured"))?;
                    core_sources::smb::read_smb_range(&cfg, &rel_path, start, end).await
                })
            }));

            let app_handle_discord = app.handle().clone();
            let discord = Arc::new(DiscordService::new(
                Arc::clone(&vault),
                http.clone(),
                Arc::new(move |state| {
                    let _ = app_handle_discord.emit(
                        "bridge://event",
                        json!({ "event": "discord.state", "data": state }),
                    );
                }),
            ));

            let app_handle_audio = app.handle().clone();
            let playback = Arc::new(NativeAudioEngine::new(Arc::new(move |track_id| {
                let _ = app_handle_audio.emit(
                    "audio://track-ended",
                    json!({ "trackId": track_id }),
                );
            })));

            let app_handle_cast_state = app.handle().clone();
            let app_handle_cast_end = app.handle().clone();
            let cast = Arc::new(CastService::new(
                http.clone(),
                Arc::new(move |cast_state| {
                    let _ = app_handle_cast_state.emit("cast://state", cast_state);
                }),
                Arc::new(move |track_id| {
                    let _ = app_handle_cast_end.emit(
                        "cast://track-ended",
                        json!({ "trackId": track_id }),
                    );
                }),
            ));

            let app_handle_mobile = app.handle().clone();
            let app_handle_pair = app.handle().clone();
            let mobile_sync = Arc::new(MobileSyncService::with_callbacks(
                Arc::clone(&stats),
                Arc::new(move |peer| {
                    let _ = app_handle_mobile.emit("stats://updated", json!({}));
                    let _ = app_handle_mobile.emit("mobile-sync://updated", &peer);
                }),
                Arc::new(move |paired| {
                    let _ = app_handle_pair.emit("pairing://mobile-paired", &paired);
                }),
            ));

            let (desktop_prefs, prefs_path) = DesktopPrefs::load_default();
            let initial_tray = desktop_prefs.minimize_to_tray;
            let startup_prefs = desktop_prefs.clone();

            let tap_server = tauri::async_runtime::block_on(AudioTapServer::start(playback.tap_buffer()))
                .expect("start loopback audio tap server");
            let audio_tap_url = tap_server.ws_url().to_string();

            let playback_hotplug = Arc::clone(&playback);
            let app_handle_hotplug = app.handle().clone();
            let audio_hotplug = AudioHotplugWatcher::start(Arc::new(move || {
                playback_hotplug.handle_devices_changed();
                let _ = app_handle_hotplug.emit("audio://devices-changed", json!({}));
            }));

            let mut vibrancy = "none".to_string();
            let mut smtc_ctrl: Option<SmtcController> = None;

            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                {
                    if window_vibrancy::apply_mica(&window, None).is_ok() {
                        vibrancy = "mica".to_string();
                    } else if window_vibrancy::apply_acrylic(&window, Some((0, 0, 0, 235))).is_ok() {
                        vibrancy = "acrylic".to_string();
                    }
                    if let Ok(hwnd) = window.hwnd() {
                        let smtc_handle = app.handle().clone();
                        smtc_ctrl = Some(SmtcController::attach(hwnd.0 as usize, move |ev| {
                            let _ = smtc_handle.emit("desktop://media-action", ev);
                        }));
                    }
                }
            }

            let window_state_ready = Arc::new(AtomicBool::new(false));
            let window_save_seq = Arc::new(AtomicU64::new(0));
            let state = AppState {
                vault: Arc::clone(&vault),
                yt_auth: Arc::clone(&yt_auth),
                spotify: Arc::clone(&spotify),
                lyrics: Arc::clone(&lyrics),
                proxy: Arc::new(proxy),
                potoken: Arc::new(potoken_window::PoTokenService::new()),
                sources: Arc::clone(&sources),
                discord,
                scrobble: Arc::clone(&scrobble),
                library: Arc::clone(&library),
                stats: Arc::clone(&stats),
                playback,
                cast,
                mobile_sync,
                audio_tap_url,
                _audio_hotplug: audio_hotplug,
                smtc: Mutex::new(smtc_ctrl),
                vibrancy_mode: Mutex::new(vibrancy),
                prefs: Mutex::new(desktop_prefs),
                prefs_path,
                window_state_ready: Arc::clone(&window_state_ready),
                window_save_seq,
                http: http.clone(),
                ota: ota_for_state,
            };
            app.manage(state);

            if let Some(window) = app.get_webview_window("main") {
                window_state::restore_main_window(&window, &startup_prefs);
            }
            window_state_ready.store(true, Ordering::Release);

            if let Err(err) = tray::sync_tray(app.handle(), initial_tray) {
                tracing::warn!("System tray setup failed: {err}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                let app_handle = window.app_handle();
                match event {
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                        if let Some(webview) = app_handle.get_webview_window("main") {
                            let state = app_handle.state::<AppState>();
                            window_state::schedule_debounced_save(&webview, &state);
                        }
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        let state = window.state::<AppState>();
                        if let Some(webview) = app_handle.get_webview_window("main") {
                            window_state::capture_and_flush_now(&webview, &state);
                        }
                        if state.prefs.lock().minimize_to_tray {
                            api.prevent_close();
                            let _ = window.hide();
                        } else {
                            api.prevent_close();
                            let _ = window.hide();
                            let handle = app_handle.clone();
                            tauri::async_runtime::spawn(async move {
                                shutdown_and_exit(&handle).await;
                            });
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_desktop_bootstrap,
            commands::set_minimize_to_tray,
            commands::set_window_startup_mode,
            commands::bridge_call,
            commands::open_yt_sign_in,
            commands::sign_out_yt,
            commands::yt_export_session_payload,
            commands::yt_import_session_payload,
            commands::auth_get_session_meta,
            commands::auth_set_skip_sign_in_prompt,
            commands::auth_promote_temporary_session,
            commands::auth_sign_in_with_code,
            commands::auth_sign_in_with_qr,
            commands::bitchord_account_get_session,
            commands::bitchord_account_save_session,
            commands::bitchord_account_promote_session,
            commands::bitchord_account_clear_session,
            commands::get_device_identity,
            commands::smtc_update_metadata,
            commands::smtc_update_playback,
            commands::scrobble_get_state,
            commands::scrobble_update_config,
            commands::scrobble_disconnect_lastfm,
            commands::scrobble_lastfm_start,
            commands::scrobble_lastfm_finish,
            commands::scrobble_now_playing,
            commands::scrobble_submit,
            commands::downloads_list,
            commands::downloads_start,
            commands::downloads_delete,
            commands::downloads_media_url,
            commands::local_list_folders,
            commands::local_add_folder,
            commands::local_remove_folder,
            commands::local_scan,
            commands::local_list_tracks,
            commands::local_media_url,
            commands::audio_list_devices,
            commands::audio_snapshot,
            commands::audio_update_settings,
            commands::audio_play_file,
            commands::audio_queue_gapless_next,
            commands::audio_pause,
            commands::audio_resume,
            commands::audio_stop,
            commands::audio_seek,
            commands::audio_set_volume,
            commands::audio_start_tap,
            commands::audio_stop_tap,
            commands::audio_flush_tap,
            commands::audio_probe_asio_driver,
            commands::audio_open_asio_control_panel,
            commands::cast_support_status,
            commands::cast_get_state,
            commands::cast_discover,
            commands::cast_load_media,
            commands::cast_play,
            commands::cast_pause,
            commands::cast_seek,
            commands::cast_set_volume,
            commands::cast_disconnect,
            commands::cast_open_windows_cast,
            commands::cast_open_windows_cast_settings,
            commands::stats_record_sample,
            commands::stats_flush,
            commands::stats_get_summary,
            commands::stats_export_backup,
            commands::stats_export_combined_backup,
            commands::stats_import_backup,
            commands::stats_merge_peer_backup,
            commands::stats_list_synced_peers,
            commands::stats_remove_synced_peer,
            commands::mobile_sync_status,
            commands::mobile_sync_start_server,
            commands::mobile_sync_stop_server,
            commands::mobile_sync_rotate_pin,
            commands::pairing_start_desktop_qr,
            commands::pairing_stop_desktop_qr,
            commands::pairing_status,
            commands::replay_save_file,
            commands::check_for_updates,
            commands::updater_get_prefs,
            commands::updater_set_prefs,
            commands::download_update,
            commands::install_update,
            commands::schedule_install_on_exit,
            commands::clear_scheduled_install,
            commands::ota_mark_healthy,
            commands::exit_app,
            commands::get_watermark_status,
            commands::open_devtools_window,
            commands::sources_get_state,
            commands::sources_set_addons,
            commands::sources_set_jiosaavn,
            commands::sources_set_backup_fallback,
            commands::sources_related_backup,
            commands::sources_probe_backups,
            commands::sources_ytdlp_status,
            commands::sources_ytdlp_install,
            commands::sources_resolve_ytdlp_video,
            commands::yt_potoken_warm,
            commands::yt_potoken_mint,
            commands::yt_potoken_invalidate,
            commands::sources_set_tolerance,
            commands::sources_identify_addon,
            commands::sources_probe_addon,
            commands::sources_search_source,
            commands::sources_resolve_candidate,
            commands::sources_clear_addon_caches,
            commands::webdav_test,
            commands::webdav_save,
            commands::webdav_disconnect,
            commands::webdav_list_tracks,
            commands::smb_test,
            commands::smb_save,
            commands::smb_disconnect,
            commands::smb_list_tracks,
            commands::audio_play_remote_source,
        ])
        .run({
            let mut context = tauri::generate_context!();
            let inner = context.set_assets(Box::new(ota_assets::EmptyAssets));
            context.set_assets(Box::new(ota_assets::OverlayAssets::new(inner, ota_for_assets)));
            context
        })
        .expect("error while running BitChord Desktop");
}
