use crate::addon::search_addon;
use crate::jiosaavn::search_songs as search_jiosaavn;
use crate::model::{BackupClientHealth, SourceCandidateTrack};
use crate::soundcloud;
use core_auth::StoredAddonConfig;
use std::collections::HashSet;
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const BACKUP_SEARCH_TIMEOUT: Duration = Duration::from_secs(5);

pub async fn search_backup_catalog(
    http: &reqwest::Client,
    addons: &[StoredAddonConfig],
    query: &str,
) -> Vec<SourceCandidateTrack> {
    let q = query.trim();
    if q.is_empty() {
        return Vec::new();
    }

    let enabled_addons: Vec<StoredAddonConfig> = addons.iter().filter(|a| a.enabled).cloned().collect();
    let (addon_results, jio_res, sc_res) = tokio::join!(
        async {
            let mut combined = Vec::new();
            for cfg in enabled_addons.into_iter().take(2) {
                if let Ok(Ok(hits)) =
                    tokio::time::timeout(BACKUP_SEARCH_TIMEOUT, search_addon(http, &cfg, q, None, None)).await
                {
                    combined.extend(hits);
                }
            }
            combined
        },
        tokio::time::timeout(BACKUP_SEARCH_TIMEOUT, search_jiosaavn(http, q)),
        tokio::time::timeout(BACKUP_SEARCH_TIMEOUT, soundcloud::search_tracks(http, q)),
    );

    let mut items = Vec::new();
    let mut seen_keys = HashSet::new();
    push_deduped(&mut items, &mut seen_keys, addon_results, 12);
    if let Ok(Ok(sc_hits)) = sc_res {
        push_deduped(&mut items, &mut seen_keys, sc_hits, 12);
    }
    if let Ok(Ok(jio_hits)) = jio_res {
        push_deduped(&mut items, &mut seen_keys, jio_hits, 12);
    }
    items
}

pub async fn probe_backup_clients(http: &reqwest::Client) -> Vec<BackupClientHealth> {
    let (ytdlp_health, sc_health, jio_health) = tokio::join!(
        crate::ytdlp::probe_health(),
        async {
            let started = Instant::now();
            match tokio::time::timeout(PROBE_TIMEOUT, soundcloud::search_tracks(http, "music")).await {
                Ok(Ok(hits)) => BackupClientHealth {
                    id: "soundcloud".to_string(),
                    name: "SoundCloud".to_string(),
                    ok: true,
                    detail: if hits.is_empty() {
                        "Reachable".to_string()
                    } else {
                        format!("Connected ({} tracks sampled)", hits.len())
                    },
                    latency_ms: started.elapsed().as_millis() as u64,
                },
                Ok(Err(err)) => BackupClientHealth {
                    id: "soundcloud".to_string(),
                    name: "SoundCloud".to_string(),
                    ok: false,
                    detail: err.to_string(),
                    latency_ms: started.elapsed().as_millis() as u64,
                },
                Err(_) => BackupClientHealth {
                    id: "soundcloud".to_string(),
                    name: "SoundCloud".to_string(),
                    ok: false,
                    detail: "Timed out".to_string(),
                    latency_ms: started.elapsed().as_millis() as u64,
                },
            }
        },
        async {
            let started = Instant::now();
            match tokio::time::timeout(PROBE_TIMEOUT, search_jiosaavn(http, "music")).await {
                Ok(Ok(hits)) => BackupClientHealth {
                    id: "jiosaavn".to_string(),
                    name: "JioSaavn".to_string(),
                    ok: true,
                    detail: if hits.is_empty() {
                        "Reachable".to_string()
                    } else {
                        format!("Connected ({} tracks sampled)", hits.len())
                    },
                    latency_ms: started.elapsed().as_millis() as u64,
                },
                Ok(Err(err)) => BackupClientHealth {
                    id: "jiosaavn".to_string(),
                    name: "JioSaavn".to_string(),
                    ok: false,
                    detail: err.to_string(),
                    latency_ms: started.elapsed().as_millis() as u64,
                },
                Err(_) => BackupClientHealth {
                    id: "jiosaavn".to_string(),
                    name: "JioSaavn".to_string(),
                    ok: false,
                    detail: "Timed out".to_string(),
                    latency_ms: started.elapsed().as_millis() as u64,
                },
            }
        }
    );

    vec![ytdlp_health, sc_health, jio_health]
}

fn push_deduped(
    out: &mut Vec<SourceCandidateTrack>,
    seen: &mut HashSet<String>,
    items: Vec<SourceCandidateTrack>,
    cap: usize,
) {
    let mut added = 0;
    for item in items {
        if added >= cap {
            break;
        }
        let key = format!(
            "{}::{}",
            item.source_id,
            item.id
        );
        if seen.insert(key) {
            out.push(item);
            added += 1;
        }
    }
}
