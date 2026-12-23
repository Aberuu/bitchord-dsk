use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SmtcStateKind {
    Playing,
    Paused,
    Stopped,
}

/// Maps player lifecycle states to SMTC playback states.
/// Loading and buffering stay Playing so track changes never trigger spurious pause echoes.
pub(crate) fn map_smtc_status(status: &str) -> SmtcStateKind {
    match status {
        "playing" | "loading" | "buffering" => SmtcStateKind::Playing,
        "paused" => SmtcStateKind::Paused,
        _ => SmtcStateKind::Stopped,
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmtcMetadata {
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub cover_url: Option<String>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmtcPlayback {
    pub status: String,
    pub position_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmtcEventPayload {
    pub action: String,
    pub position_ms: Option<u64>,
}

enum SmtcCommand {
    SetMetadata(SmtcMetadata),
    SetPlayback(SmtcPlayback),
}

/// Drains queued commands so only the latest metadata and playback state are sent to WinRT.
fn coalesce_commands(
    first: SmtcCommand,
    rx: &Receiver<SmtcCommand>,
) -> (Option<SmtcMetadata>, Option<SmtcPlayback>) {
    let mut latest_meta = None;
    let mut latest_pb = None;
    let mut apply = |cmd: SmtcCommand| match cmd {
        SmtcCommand::SetMetadata(meta) => latest_meta = Some(meta),
        SmtcCommand::SetPlayback(pb) => latest_pb = Some(pb),
    };
    apply(first);
    while let Ok(next) = rx.try_recv() {
        apply(next);
    }
    (latest_meta, latest_pb)
}

pub struct SmtcController {
    tx: Option<Sender<SmtcCommand>>,
}

impl SmtcController {
    #[cfg(windows)]
    pub fn attach<F>(hwnd: usize, on_event: F) -> Self
    where
        F: Fn(SmtcEventPayload) + Send + 'static,
    {
        let (tx, rx) = mpsc::channel::<SmtcCommand>();
        let last_meta_applied: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
        let last_meta_for_cb = Arc::clone(&last_meta_applied);
        // Dedicated thread owns the WinRT SMTC controller so callers never block the UI thread.
        std::thread::Builder::new()
            .name("bitchord-smtc".into())
            .spawn(move || {
                use souvlaki::{
                    MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition,
                    PlatformConfig,
                };

                let config = PlatformConfig {
                    dbus_name: "bitchord",
                    display_name: "BitChord",
                    hwnd: Some(hwnd as *mut std::ffi::c_void),
                };
                let Ok(mut controls) = MediaControls::new(config) else {
                    tracing::warn!("Failed to initialize Windows SMTC controls");
                    return;
                };

                let attach_res = controls.attach(move |event| {
                    let payload = match event {
                        MediaControlEvent::Play => Some(SmtcEventPayload {
                            action: "play".into(),
                            position_ms: None,
                        }),
                        MediaControlEvent::Pause => Some(SmtcEventPayload {
                            action: "pause".into(),
                            position_ms: None,
                        }),
                        MediaControlEvent::Toggle => Some(SmtcEventPayload {
                            action: "toggle".into(),
                            position_ms: None,
                        }),
                        MediaControlEvent::Next => Some(SmtcEventPayload {
                            action: "next".into(),
                            position_ms: None,
                        }),
                        MediaControlEvent::Previous => Some(SmtcEventPayload {
                            action: "previous".into(),
                            position_ms: None,
                        }),
                        MediaControlEvent::Stop => {
                            let recent_meta = last_meta_for_cb
                                .lock()
                                .is_some_and(|at| at.elapsed() < Duration::from_millis(400));
                            if recent_meta {
                                None
                            } else {
                                Some(SmtcEventPayload {
                                    action: "stop".into(),
                                    position_ms: None,
                                })
                            }
                        }
                        MediaControlEvent::SetPosition(MediaPosition(dur)) => {
                            Some(SmtcEventPayload {
                                action: "seek".into(),
                                position_ms: Some(dur.as_millis() as u64),
                            })
                        }
                        _ => None,
                    };
                    if let Some(p) = payload {
                        on_event(p);
                    }
                });
                if let Err(err) = attach_res {
                    tracing::warn!("Failed to attach SMTC event listener: {err:?}");
                }

                while let Ok(first) = rx.recv() {
                    let (latest_meta, latest_pb) = coalesce_commands(first, &rx);
                    if let Some(meta) = latest_meta {
                        *last_meta_applied.lock() = Some(Instant::now());
                        let _ = controls.set_metadata(MediaMetadata {
                            title: Some(meta.title.as_str()),
                            artist: meta.artist.as_deref(),
                            album: meta.album.as_deref(),
                            cover_url: meta.cover_url.as_deref(),
                            duration: meta.duration_ms.map(Duration::from_millis),
                        });
                        *last_meta_applied.lock() = Some(Instant::now());
                    }
                    if let Some(pb) = latest_pb {
                        let progress = pb
                            .position_ms
                            .map(|ms| MediaPosition(Duration::from_millis(ms)));
                        let state = match map_smtc_status(pb.status.as_str()) {
                            SmtcStateKind::Playing => MediaPlayback::Playing { progress },
                            SmtcStateKind::Paused => MediaPlayback::Paused { progress },
                            SmtcStateKind::Stopped => MediaPlayback::Stopped,
                        };
                        let _ = controls.set_playback(state);
                    }
                }
            })
            .ok();

        Self { tx: Some(tx) }
    }

    #[cfg(not(windows))]
    pub fn attach<F>(_hwnd: usize, _on_event: F) -> Self
    where
        F: Fn(SmtcEventPayload) + Send + 'static,
    {
        Self { tx: None }
    }

    pub fn update_metadata(&self, metadata: SmtcMetadata) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(SmtcCommand::SetMetadata(metadata));
        }
    }

    pub fn update_playback(&self, playback: SmtcPlayback) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(SmtcCommand::SetPlayback(playback));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_loading_and_buffering_to_playing_state() {
        assert_eq!(map_smtc_status("playing"), SmtcStateKind::Playing);
        assert_eq!(map_smtc_status("loading"), SmtcStateKind::Playing);
        assert_eq!(map_smtc_status("buffering"), SmtcStateKind::Playing);
        assert_eq!(map_smtc_status("paused"), SmtcStateKind::Paused);
        assert_eq!(map_smtc_status("idle"), SmtcStateKind::Stopped);
        assert_eq!(map_smtc_status("error"), SmtcStateKind::Stopped);
    }

    #[test]
    fn coalesces_queued_commands_to_latest_metadata_and_playback() {
        let (tx, rx) = mpsc::channel();
        tx.send(SmtcCommand::SetPlayback(SmtcPlayback {
            status: "paused".into(),
            position_ms: Some(100),
        }))
        .unwrap();
        tx.send(SmtcCommand::SetMetadata(SmtcMetadata {
            title: "First".into(),
            artist: None,
            album: None,
            cover_url: None,
            duration_ms: Some(1000),
        }))
        .unwrap();
        tx.send(SmtcCommand::SetMetadata(SmtcMetadata {
            title: "Second".into(),
            artist: Some("Artist".into()),
            album: None,
            cover_url: None,
            duration_ms: Some(2000),
        }))
        .unwrap();
        tx.send(SmtcCommand::SetPlayback(SmtcPlayback {
            status: "playing".into(),
            position_ms: Some(500),
        }))
        .unwrap();

        let first = rx.recv().unwrap();
        let (meta, pb) = coalesce_commands(first, &rx);
        assert_eq!(meta.unwrap().title, "Second");
        let pb = pb.unwrap();
        assert_eq!(pb.status, "playing");
        assert_eq!(pb.position_ms, Some(500));
    }
}
