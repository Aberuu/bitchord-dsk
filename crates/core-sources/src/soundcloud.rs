use crate::model::{ResolvedSourceStream, SourceCandidateTrack};
use anyhow::{anyhow, Result};
use parking_lot::RwLock;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use url::Url;

const API_BASE: &str = "https://api-v2.soundcloud.com";
const WEB_HOME: &str = "https://soundcloud.com";
const CLIENT_ID_TTL: Duration = Duration::from_secs(3 * 3600);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(6);
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

struct CachedClientId {
    value: String,
    fetched_at: Instant,
}

static CLIENT_ID_CACHE: OnceLock<RwLock<Option<CachedClientId>>> = OnceLock::new();

fn client_id_store() -> &'static RwLock<Option<CachedClientId>> {
    CLIENT_ID_CACHE.get_or_init(|| RwLock::new(None))
}

#[derive(Debug, Deserialize)]
struct SearchResponse {
    #[serde(default)]
    collection: Vec<RawTrack>,
}

#[derive(Debug, Deserialize)]
struct RawTrack {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    duration: Option<u64>,
    #[serde(default)]
    artwork_url: Option<String>,
    #[serde(default)]
    streamable: Option<bool>,
    #[serde(default)]
    policy: Option<String>,
    #[serde(default)]
    user: Option<RawUser>,
    #[serde(default)]
    media: Option<RawMedia>,
}

#[derive(Debug, Deserialize)]
struct RawUser {
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    avatar_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawMedia {
    #[serde(default)]
    transcodings: Vec<RawTranscoding>,
}

#[derive(Debug, Deserialize)]
struct RawTranscoding {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    preset: Option<String>,
    #[serde(default)]
    snipped: Option<bool>,
    #[serde(default)]
    format: Option<RawFormat>,
}

#[derive(Debug, Deserialize)]
struct RawFormat {
    #[serde(default)]
    protocol: Option<String>,
    #[serde(default)]
    mime_type: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ResolveStreamResponse {
    #[serde(default)]
    url: Option<String>,
}

fn extract_asset_urls_from_html(html: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let mut rest = html;
    while let Some(pos) = rest.find("https://a-v2.sndcdn.com/assets/") {
        let slice = &rest[pos..];
        let end = slice
            .find(['"', '\'', ' ', '<', '>'])
            .unwrap_or(slice.len());
        let candidate = &slice[..end];
        if candidate.ends_with(".js") && !urls.iter().any(|u| u == candidate) {
            urls.push(candidate.to_string());
        }
        rest = &slice[end..];
    }
    urls
}

fn extract_client_id_from_script(js: &str) -> Option<String> {
    for needle in ["client_id:\"", "client_id=\"", "client_id:'", "client_id='"] {
        let mut rest = js;
        while let Some(pos) = rest.find(needle) {
            let after = &rest[pos + needle.len()..];
            let quote = needle.as_bytes()[needle.len() - 1] as char;
            if let Some(end) = after.find(quote) {
                let token = &after[..end];
                if (24..=48).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric()) {
                    return Some(token.to_string());
                }
            }
            rest = &rest[pos + needle.len()..];
        }
    }
    None
}

async fn fetch_fresh_client_id(http: &reqwest::Client, home_url: &str) -> Result<String> {
    let html = http
        .get(home_url)
        .timeout(REQUEST_TIMEOUT)
        .header("User-Agent", BROWSER_UA)
        .send()
        .await?
        .text()
        .await?;

    let assets = extract_asset_urls_from_html(&html);
    for asset_url in assets.into_iter().rev().take(6) {
        let Ok(resp) = http
            .get(&asset_url)
            .timeout(REQUEST_TIMEOUT)
            .header("User-Agent", BROWSER_UA)
            .send()
            .await
        else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(body) = resp.text().await else {
            continue;
        };
        if let Some(id) = extract_client_id_from_script(&body) {
            return Ok(id);
        }
    }
    Err(anyhow!("Could not extract SoundCloud client_id"))
}

pub async fn get_client_id(http: &reqwest::Client, force_refresh: bool) -> Result<String> {
    if !force_refresh {
        let guard = client_id_store().read();
        if let Some(cached) = guard.as_ref() {
            if cached.fetched_at.elapsed() < CLIENT_ID_TTL {
                return Ok(cached.value.clone());
            }
        }
    }
    let fresh = fetch_fresh_client_id(http, WEB_HOME).await?;
    *client_id_store().write() = Some(CachedClientId {
        value: fresh.clone(),
        fetched_at: Instant::now(),
    });
    Ok(fresh)
}

fn pick_best_transcoding(track: &RawTrack) -> Option<(&RawTranscoding, &'static str, &'static str, &'static str, Option<i64>)> {
    let list = &track.media.as_ref()?.transcodings;
    // Prefer direct progressive MP3/AAC streams before HLS playlists so both WebAudio and native decoders work directly.
    let mut best: Option<(&RawTranscoding, &'static str, &'static str, &'static str, Option<i64>, u8)> = None;
    for t in list {
        if t.snipped == Some(true) {
            continue;
        }
        let Some(url) = t.url.as_deref() else { continue };
        if url.trim().is_empty() || url.to_ascii_lowercase().contains("/preview/") {
            continue;
        }
        let protocol = t.format.as_ref().and_then(|f| f.protocol.as_deref()).unwrap_or("");
        let mime = t.format.as_ref().and_then(|f| f.mime_type.as_deref()).unwrap_or("");
        let preset = t.preset.as_deref().unwrap_or("");

        let candidate = if protocol == "progressive" && mime.contains("mpeg") {
            (t, "audio/mpeg", "mp3", "MP3", Some(128), 0u8)
        } else if protocol == "progressive" {
            (t, "audio/mp4", "mp4", "AAC", Some(160), 1u8)
        } else if protocol == "hls" && (preset.contains("aac_160") || mime.contains("mp4a")) {
            let kbps = if preset.contains("96") { 96 } else { 160 };
            let rank = if kbps >= 160 { 2u8 } else { 4u8 };
            (t, "application/vnd.apple.mpegurl", "m3u8", "AAC", Some(kbps), rank)
        } else if protocol == "hls" && mime.contains("mpeg") {
            (t, "application/vnd.apple.mpegurl", "m3u8", "MP3", Some(128), 3u8)
        } else {
            continue;
        };

        if best.as_ref().is_none_or(|prev| candidate.5 < prev.5) {
            best = Some(candidate);
        }
    }
    best.map(|(t, mime, fmt, codec, kbps, _)| (t, mime, fmt, codec, kbps))
}

fn upgrade_artwork(url: Option<&str>) -> Option<String> {
    let raw = url?.trim();
    if raw.is_empty() {
        return None;
    }
    Some(raw.replace("-large.", "-t500x500."))
}

fn map_tracks(collection: Vec<RawTrack>) -> Vec<SourceCandidateTrack> {
    collection
        .into_iter()
        .filter_map(|track| {
            if track.streamable == Some(false) {
                return None;
            }
            if matches!(track.policy.as_deref(), Some("SNIP" | "BLOCK")) {
                return None;
            }
            let title = track.title.as_deref()?.trim().to_string();
            if title.is_empty() || track.id == 0 {
                return None;
            }
            let (picked, mime, fmt, codec, kbps) = pick_best_transcoding(&track)?;
            let transcoding_url = picked.url.clone()?;
            let artist = track
                .user
                .as_ref()
                .and_then(|u| u.username.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("SoundCloud Artist")
                .to_string();
            let art = upgrade_artwork(track.artwork_url.as_deref())
                .or_else(|| upgrade_artwork(track.user.as_ref().and_then(|u| u.avatar_url.as_deref())));
            let duration_sec = track.duration.and_then(|ms| i64::try_from(ms / 1000).ok()).filter(|&s| s > 0);

            Some(SourceCandidateTrack {
                id: track.id.to_string(),
                source_id: "soundcloud".to_string(),
                source_name: "SoundCloud".to_string(),
                title,
                artist,
                album: None,
                duration_sec,
                explicit: false,
                artwork_url: art,
                stream_url: None,
                resolver_url: Some(transcoding_url),
                headers: HashMap::new(),
                mime_type: Some(mime.to_string()),
                format: Some(fmt.to_string()),
                codec: Some(codec.to_string()),
                bitrate_kbps: kbps,
                sample_rate_hz: Some(44_100),
                bit_depth: None,
                lossless: false,
                transport: if fmt == "m3u8" { Some("hls".to_string()) } else { None },
                hi_res: false,
                dolby_atmos: false,
                quality_label: None,
            })
        })
        .collect()
}

pub async fn search_tracks_with_config(
    http: &reqwest::Client,
    api_base: &str,
    client_id: &str,
    query: &str,
) -> Result<Vec<SourceCandidateTrack>> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let mut url = Url::parse(&format!("{}/search/tracks", api_base.trim_end_matches('/')))?;
    url.query_pairs_mut()
        .append_pair("q", q)
        .append_pair("limit", "15")
        .append_pair("client_id", client_id);

    let resp = http
        .get(url)
        .timeout(REQUEST_TIMEOUT)
        .header("User-Agent", BROWSER_UA)
        .send()
        .await?;
    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(anyhow!("SoundCloud auth expired ({})", status.as_u16()));
    }
    if !status.is_success() {
        return Err(anyhow!("SoundCloud HTTP {}", status.as_u16()));
    }
    let body: SearchResponse = resp.json().await?;
    Ok(map_tracks(body.collection))
}

pub async fn search_tracks(http: &reqwest::Client, query: &str) -> Result<Vec<SourceCandidateTrack>> {
    let cid = get_client_id(http, false).await?;
    match search_tracks_with_config(http, API_BASE, &cid, query).await {
        Ok(items) => Ok(items),
        Err(err) if err.to_string().contains("auth expired") => {
            let fresh = get_client_id(http, true).await?;
            search_tracks_with_config(http, API_BASE, &fresh, query).await
        }
        Err(err) => Err(err),
    }
}

pub async fn related_tracks(
    http: &reqwest::Client,
    track_id: &str,
    fallback_query: &str,
) -> Result<Vec<SourceCandidateTrack>> {
    let numeric_id = track_id.trim();
    if !numeric_id.is_empty() && numeric_id.chars().all(|c| c.is_ascii_digit()) {
        if let Ok(cid) = get_client_id(http, false).await {
            if let Ok(mut url) = Url::parse(&format!("{API_BASE}/tracks/{numeric_id}/related")) {
                url.query_pairs_mut()
                    .append_pair("limit", "15")
                    .append_pair("client_id", &cid);
                if let Ok(resp) = http
                    .get(url)
                    .timeout(REQUEST_TIMEOUT)
                    .header("User-Agent", BROWSER_UA)
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        if let Ok(body) = resp.json::<SearchResponse>().await {
                            let items = map_tracks(body.collection);
                            if !items.is_empty() {
                                return Ok(items);
                            }
                        }
                    }
                }
            }
        }
    }
    search_tracks(http, fallback_query).await
}

pub async fn resolve_stream_with_client_id(
    http: &reqwest::Client,
    client_id: &str,
    candidate: &SourceCandidateTrack,
) -> Result<ResolvedSourceStream> {
    let raw = candidate
        .resolver_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("SoundCloud track {} is missing a stream resolver URL", candidate.id))?;
    let mut url = Url::parse(raw)?;
    url.query_pairs_mut().append_pair("client_id", client_id);

    let resp = http
        .get(url)
        .timeout(REQUEST_TIMEOUT)
        .header("User-Agent", BROWSER_UA)
        .send()
        .await?;
    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(anyhow!("SoundCloud auth expired ({})", status.as_u16()));
    }
    if !status.is_success() {
        return Err(anyhow!("SoundCloud stream HTTP {}", status.as_u16()));
    }
    let payload: ResolveStreamResponse = resp.json().await?;
    let resolved_url = payload
        .url
        .filter(|u| !u.trim().is_empty())
        .ok_or_else(|| anyhow!("SoundCloud returned an empty stream URL"))?;

    Ok(ResolvedSourceStream {
        source_id: candidate.source_id.clone(),
        source_name: candidate.source_name.clone(),
        track_id: candidate.id.clone(),
        url: resolved_url,
        headers: HashMap::new(),
        mime_type: candidate.mime_type.clone(),
        format: candidate.format.clone(),
        codec: candidate.codec.clone(),
        bitrate_kbps: candidate.bitrate_kbps,
        sample_rate_hz: candidate.sample_rate_hz,
        bit_depth: candidate.bit_depth,
        lossless: false,
        transport: candidate.transport.clone(),
        hi_res: false,
        dolby_atmos: false,
        quality_label: None,
    })
}

pub async fn resolve_stream(
    http: &reqwest::Client,
    candidate: &SourceCandidateTrack,
) -> Result<ResolvedSourceStream> {
    let cid = get_client_id(http, false).await?;
    match resolve_stream_with_client_id(http, &cid, candidate).await {
        Ok(stream) => Ok(stream),
        Err(err) if err.to_string().contains("auth expired") => {
            let fresh = get_client_id(http, true).await?;
            resolve_stream_with_client_id(http, &fresh, candidate).await
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Json, Router};
    use tokio::net::TcpListener;

    #[test]
    fn extracts_client_id_from_script_bundle() {
        let js = r#"var x=1,y={client_id:"AbCdEfGhIjKlMnOpQrStUvWxYz123456"};"#;
        assert_eq!(
            extract_client_id_from_script(js).as_deref(),
            Some("AbCdEfGhIjKlMnOpQrStUvWxYz123456")
        );
    }

    #[tokio::test]
    async fn search_and_resolve_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());
        let trans_url = format!("{base}/trans/200");

        let app = Router::new()
            .route(
                "/search/tracks",
                get({
                    let trans_url = trans_url.clone();
                    move || async move {
                        Json(serde_json::json!({
                            "collection": [
                                {
                                    "id": 100,
                                    "title": "Preview Only",
                                    "policy": "SNIP",
                                    "streamable": true,
                                    "duration": 30000,
                                    "media": { "transcodings": [] }
                                },
                                {
                                    "id": 200,
                                    "title": "Tarot",
                                    "policy": "ALLOW",
                                    "streamable": true,
                                    "duration": 289000,
                                    "artwork_url": "https://i1.sndcdn.com/artworks-1-large.jpg",
                                    "user": { "username": ".Feast" },
                                    "media": {
                                        "transcodings": [
                                            {
                                                "url": trans_url,
                                                "preset": "aac_160k",
                                                "snipped": false,
                                                "format": { "protocol": "hls", "mime_type": "audio/mp4; codecs=\"mp4a.40.2\"" }
                                            }
                                        ]
                                    }
                                }
                            ]
                        }))
                    }
                }),
            )
            .route(
                "/trans/200",
                get(|| async { Json(serde_json::json!({ "url": "https://cdn.example.com/tarot.m3u8" })) }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let http = reqwest::Client::new();
        let hits = search_tracks_with_config(&http, &base, "test_client_id_1234567890123456", "tarot")
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "Tarot");
        assert_eq!(hits[0].artist, ".Feast");
        assert_eq!(hits[0].artwork_url.as_deref(), Some("https://i1.sndcdn.com/artworks-1-t500x500.jpg"));

        let resolved = resolve_stream_with_client_id(&http, "test_client_id_1234567890123456", &hits[0])
            .await
            .unwrap();
        assert_eq!(resolved.url, "https://cdn.example.com/tarot.m3u8");
        assert_eq!(resolved.codec.as_deref(), Some("AAC"));
        assert_eq!(hits[0].transport.as_deref(), Some("hls"));
    }

    #[test]
    fn rejects_preview_urls_and_tags_hls_transport() {
        let items = map_tracks(vec![
            RawTrack {
                id: 1,
                title: Some("Snipped Preview".into()),
                duration: Some(30_000),
                artwork_url: None,
                streamable: Some(true),
                policy: Some("ALLOW".into()),
                user: Some(RawUser {
                    username: Some("Artist".into()),
                    avatar_url: None,
                }),
                media: Some(RawMedia {
                    transcodings: vec![RawTranscoding {
                        url: Some("https://api-v2.soundcloud.com/media/1/stream/preview/hls".into()),
                        preset: Some("aac_160k".into()),
                        snipped: None,
                        format: Some(RawFormat {
                            protocol: Some("hls".into()),
                            mime_type: Some("audio/mp4; codecs=\"mp4a.40.2\"".into()),
                        }),
                    }],
                }),
            },
            RawTrack {
                id: 2,
                title: Some("Full Track".into()),
                duration: Some(210_000),
                artwork_url: None,
                streamable: Some(true),
                policy: Some("ALLOW".into()),
                user: Some(RawUser {
                    username: Some("Artist".into()),
                    avatar_url: None,
                }),
                media: Some(RawMedia {
                    transcodings: vec![RawTranscoding {
                        url: Some("https://api-v2.soundcloud.com/media/2/stream/hls".into()),
                        preset: Some("aac_160k".into()),
                        snipped: Some(false),
                        format: Some(RawFormat {
                            protocol: Some("hls".into()),
                            mime_type: Some("audio/mp4; codecs=\"mp4a.40.2\"".into()),
                        }),
                    }],
                }),
            },
        ]);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "2");
        assert_eq!(items[0].transport.as_deref(), Some("hls"));
    }
}
