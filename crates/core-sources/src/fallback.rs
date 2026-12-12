use crate::addon::search_addon;
use crate::jiosaavn::search_songs as search_jiosaavn;
use crate::model::{BackupClientHealth, BackupSuggestResult, SourceCandidateTrack};
use crate::soundcloud;
use anyhow::Result;
use core_auth::StoredAddonConfig;
use std::collections::HashSet;
use std::time::{Duration, Instant};
use url::Url;

const SUGGEST_TIMEOUT: Duration = Duration::from_secs(4);
const BACKUP_SEARCH_TIMEOUT: Duration = Duration::from_secs(5);

pub async fn fetch_youtube_suggest(http: &reqwest::Client, query: &str) -> Result<Vec<String>> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let mut url = Url::parse("https://suggestqueries.google.com/complete/search")?;
    url.query_pairs_mut()
        .append_pair("client", "firefox")
        .append_pair("ds", "yt")
        .append_pair("q", q);

    let resp = http
        .get(url)
        .timeout(SUGGEST_TIMEOUT)
        .header("Accept", "application/json")
        .send()
        .await?;
    if !resp.status().is_success() {
        return Ok(Vec::new());
    }
    let json: serde_json::Value = resp.json().await?;
    let suggestions = json
        .get(1)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                .take(8)
                .collect()
        })
        .unwrap_or_default();
    Ok(suggestions)
}

pub async fn suggest_backup(
    http: &reqwest::Client,
    addons: &[StoredAddonConfig],
    query: &str,
) -> BackupSuggestResult {
    let q = query.trim();
    if q.is_empty() {
        return BackupSuggestResult {
            queries: Vec::new(),
            items: Vec::new(),
        };
    }

    let first_addon = addons.iter().find(|a| a.enabled);
    let (suggest_res, sc_res, jio_res, addon_res) = tokio::join!(
        tokio::time::timeout(SUGGEST_TIMEOUT, fetch_youtube_suggest(http, q)),
        tokio::time::timeout(SUGGEST_TIMEOUT, soundcloud::search_tracks(http, q)),
        tokio::time::timeout(SUGGEST_TIMEOUT, search_jiosaavn(http, q)),
        async {
            match first_addon {
                Some(cfg) => Some(
                    tokio::time::timeout(SUGGEST_TIMEOUT, search_addon(http, cfg, q, None, None)).await,
                ),
                None => None,
            }
        }
    );

    let mut queries = suggest_res.ok().and_then(|r| r.ok()).unwrap_or_default();
    let mut seen_queries: HashSet<String> = queries.iter().map(|s| s.to_lowercase()).collect();

    let mut items = Vec::new();
    let mut seen_keys = HashSet::new();

    if let Some(Ok(Ok(addon_hits))) = addon_res {
        push_deduped(&mut items, &mut seen_keys, addon_hits, 3);
    }
    if let Ok(Ok(sc_hits)) = sc_res {
        for hit in sc_hits.iter().take(3) {
            if seen_queries.insert(hit.title.to_lowercase()) && queries.len() < 8 {
                queries.push(hit.title.clone());
            }
        }
        push_deduped(&mut items, &mut seen_keys, sc_hits, 4);
    }
    if let Ok(Ok(jio_hits)) = jio_res {
        for hit in jio_hits.iter().take(2) {
            if seen_queries.insert(hit.title.to_lowercase()) && queries.len() < 8 {
                queries.push(hit.title.clone());
            }
        }
        push_deduped(&mut items, &mut seen_keys, jio_hits, 3);
    }

    BackupSuggestResult { queries, items }
}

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
    let (sc_health, jio_health) = tokio::join!(
        async {
            let started = Instant::now();
            match tokio::time::timeout(SUGGEST_TIMEOUT, soundcloud::search_tracks(http, "music")).await {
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
            match tokio::time::timeout(SUGGEST_TIMEOUT, search_jiosaavn(http, "music")).await {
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

    vec![sc_health, jio_health]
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
