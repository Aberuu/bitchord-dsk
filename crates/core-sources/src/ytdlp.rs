use crate::model::{BackupClientHealth, ResolvedSourceStream};
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Mutex;

const MIN_BINARY_BYTES: u64 = 1_000_000;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);
const EXTRACT_TIMEOUT: Duration = Duration::from_secs(22);
const VERSION_TIMEOUT: Duration = Duration::from_secs(4);
const FORMAT_SELECTOR: &str = "bestaudio[protocol=https][ext=m4a]/bestaudio[protocol=https][ext=webm]/bestaudio[protocol=https]/bestaudio[protocol^=m3u8]/bestaudio/best[protocol^=m3u8]/best";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpStatus {
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub managed: bool,
}

fn download_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn is_valid_youtube_video_id(video_id: &str) -> bool {
    video_id.len() == 11
        && video_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn binary_name() -> &'static str {
    if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    }
}

fn release_download_url() -> &'static str {
    if cfg!(target_os = "windows") {
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
    } else if cfg!(target_os = "macos") {
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos"
    } else {
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"
    }
}

pub fn managed_binary_path() -> Result<PathBuf> {
    Ok(core_auth::app_data_dir()?.join("bin").join(binary_name()))
}

pub fn find_binary() -> Option<(PathBuf, bool)> {
    if let Ok(managed) = managed_binary_path() {
        if managed.is_file() {
            return Some((managed, true));
        }
    }
    let path_var = std::env::var_os("PATH")?;
    let name = binary_name();
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some((candidate, false));
        }
    }
    None
}

fn command_no_window(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

async fn read_version(bin: &Path) -> Option<String> {
    let mut cmd = command_no_window(bin);
    cmd.arg("--version");
    let out = tokio::time::timeout(VERSION_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

pub async fn status() -> YtdlpStatus {
    match find_binary() {
        Some((path, managed)) => {
            let version = read_version(&path).await;
            YtdlpStatus {
                installed: true,
                path: Some(path.to_string_lossy().into_owned()),
                version,
                managed,
            }
        }
        None => YtdlpStatus {
            installed: false,
            path: None,
            version: None,
            managed: false,
        },
    }
}

pub async fn probe_health() -> BackupClientHealth {
    let started = Instant::now();
    match find_binary() {
        Some((path, _managed)) => match read_version(&path).await {
            Some(version) => BackupClientHealth {
                id: "ytdlp".to_string(),
                name: "yt-dlp".to_string(),
                ok: true,
                detail: format!("Ready ({version})"),
                latency_ms: started.elapsed().as_millis() as u64,
            },
            None => BackupClientHealth {
                id: "ytdlp".to_string(),
                name: "yt-dlp".to_string(),
                ok: false,
                detail: "Found binary but version check failed".to_string(),
                latency_ms: started.elapsed().as_millis() as u64,
            },
        },
        None => BackupClientHealth {
            id: "ytdlp".to_string(),
            name: "yt-dlp".to_string(),
            ok: false,
            detail: "Not installed (auto-installs on fallback)".to_string(),
            latency_ms: started.elapsed().as_millis() as u64,
        },
    }
}

pub async fn ensure_binary(http: &reqwest::Client, force_update: bool) -> Result<PathBuf> {
    let _guard = download_lock().lock().await;
    if !force_update {
        if let Some((existing, _)) = find_binary() {
            return Ok(existing);
        }
    }

    let dest = managed_binary_path()?;
    let parent = dest
        .parent()
        .ok_or_else(|| anyhow!("Invalid managed yt-dlp path"))?;
    tokio::fs::create_dir_all(parent).await?;

    let tmp_path = parent.join(format!("{}.tmp", binary_name()));
    let _ = tokio::fs::remove_file(&tmp_path).await;

    let download_res = tokio::time::timeout(DOWNLOAD_TIMEOUT, async {
        let resp = http.get(release_download_url()).send().await?;
        if !resp.status().is_success() {
            return Err(anyhow!(
                "Failed to download yt-dlp (HTTP {})",
                resp.status().as_u16()
            ));
        }
        let mut file = tokio::fs::File::create(&tmp_path).await?;
        let mut stream = resp.bytes_stream();
        let mut total_bytes: u64 = 0;
        let mut header = [0u8; 2];
        let mut header_len = 0usize;

        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res?;
            if header_len < 2 {
                for &b in chunk.iter().take(2 - header_len) {
                    header[header_len] = b;
                    header_len += 1;
                }
            }
            file.write_all(&chunk).await?;
            total_bytes += chunk.len() as u64;
        }
        file.flush().await?;
        drop(file);

        if total_bytes < MIN_BINARY_BYTES {
            return Err(anyhow!(
                "Downloaded yt-dlp binary was too small ({total_bytes} bytes)"
            ));
        }
        #[cfg(target_os = "windows")]
        if header_len < 2 || header != *b"MZ" {
            return Err(anyhow!("Downloaded yt-dlp binary is not a valid Windows executable"));
        }
        Ok::<(), anyhow::Error>(())
    })
    .await;

    match download_res {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(err);
        }
        Err(_) => {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(anyhow!("yt-dlp download timed out"));
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(&tmp_path, perms)?;
    }

    // Remove destination first on Windows so rename succeeds during updates.
    #[cfg(target_os = "windows")]
    if dest.exists() {
        tokio::fs::remove_file(&dest).await?;
    }
    tokio::fs::rename(&tmp_path, &dest).await?;
    Ok(dest)
}

pub async fn install_or_update(http: &reqwest::Client) -> Result<YtdlpStatus> {
    ensure_binary(http, true).await?;
    Ok(status().await)
}

fn is_http_url(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

fn has_audio(fmt: &Value) -> bool {
    fmt.get("acodec")
        .and_then(Value::as_str)
        .is_some_and(|a| !a.is_empty() && a != "none")
}

fn is_audio_only(fmt: &Value) -> bool {
    let vcodec = fmt.get("vcodec").and_then(Value::as_str);
    let video_none = vcodec.is_none() || vcodec == Some("none");
    video_none && has_audio(fmt)
}

fn format_tier_rank(fmt: &Value, allow_muxed_hls: bool) -> Option<(u8, i64, i64)> {
    let url = fmt.get("url").and_then(Value::as_str)?;
    if !is_http_url(url) {
        return None;
    }
    let protocol = fmt
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let abr = fmt
        .get("abr")
        .or_else(|| fmt.get("tbr"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .round() as i64;
    let ext = fmt
        .get("ext")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let ext_rank = match ext.as_str() {
        "m4a" | "mp4" => 2,
        "webm" | "opus" => 1,
        _ => 0,
    };
    if is_audio_only(fmt) {
        if protocol == "https" || protocol == "http" {
            return Some((3, abr, ext_rank));
        }
        if protocol.starts_with("m3u8") {
            return Some((2, abr, ext_rank));
        }
        return None;
    }
    if allow_muxed_hls && protocol.starts_with("m3u8") && has_audio(fmt) {
        let height = fmt.get("height").and_then(Value::as_i64).unwrap_or(i64::MAX);
        return Some((1, abr, height.saturating_neg()));
    }
    None
}

fn extract_sanitized_headers(primary: Option<&Value>, fallback: Option<&Value>) -> HashMap<String, String> {
    let obj = primary
        .and_then(Value::as_object)
        .filter(|m| !m.is_empty())
        .or_else(|| fallback.and_then(Value::as_object));
    let mut headers = HashMap::new();
    let Some(map) = obj else {
        return headers;
    };
    for (k, v) in map {
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "range" | "content-length" | "accept-encoding" | "connection"
        ) {
            continue;
        }
        if let Some(val) = v.as_str() {
            headers.insert(k.clone(), val.to_string());
        }
    }
    headers
}

fn mime_type_for(ext: Option<&str>, is_hls: bool) -> String {
    if is_hls {
        return "application/vnd.apple.mpegurl".to_string();
    }
    match ext.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("m4a") | Some("mp4") => "audio/mp4",
        Some("webm") => "audio/webm",
        Some("ogg") | Some("opus") => "audio/ogg",
        Some("mp3") => "audio/mpeg",
        _ => "audio/mp4",
    }
    .to_string()
}

fn friendly_codec(acodec: Option<&str>, ext: Option<&str>) -> Option<String> {
    let raw = acodec.unwrap_or("").to_ascii_lowercase();
    if raw.starts_with("mp4a") || raw == "aac" {
        return Some("AAC".to_string());
    }
    if raw.starts_with("opus") {
        return Some("Opus".to_string());
    }
    if raw.starts_with("mp3") {
        return Some("MP3".to_string());
    }
    if raw.starts_with("vorbis") {
        return Some("Vorbis".to_string());
    }
    match ext.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("m4a") | Some("mp4") => Some("AAC".to_string()),
        Some("webm") => Some("Opus".to_string()),
        Some("mp3") => Some("MP3".to_string()),
        _ => None,
    }
}

pub fn parse_ytdlp_stream_json(video_id: &str, raw_json: &str) -> Result<ResolvedSourceStream> {
    let root: Value = serde_json::from_str(raw_json)?;
    let is_live = root.get("is_live").and_then(Value::as_bool).unwrap_or(false);
    let pick_from_formats = |allow_muxed_hls: bool| {
        root.get("formats")
            .and_then(Value::as_array)
            .and_then(|formats| {
                formats
                    .iter()
                    .filter_map(|f| format_tier_rank(f, allow_muxed_hls).map(|rank| (rank, f)))
                    .max_by_key(|(rank, _)| *rank)
                    .map(|(_, f)| f)
            })
    };
    let chosen = pick_from_formats(false).or_else(|| pick_from_formats(true));

    let (selected, url) = match chosen {
        Some(f) => {
            let u = f
                .get("url")
                .and_then(Value::as_str)
                .filter(|u| is_http_url(u))
                .ok_or_else(|| anyhow!("yt-dlp format missing valid stream URL"))?
                .to_string();
            (f, u)
        }
        None => {
            let top_manifest = root.get("manifest_url").and_then(Value::as_str).unwrap_or("");
            let top_url = root.get("url").and_then(Value::as_str).unwrap_or("");
            if is_live && is_http_url(top_manifest) {
                (&root, top_manifest.to_string())
            } else if is_http_url(top_url) && has_audio(&root) {
                (&root, top_url.to_string())
            } else {
                return Err(anyhow!("yt-dlp output contained no playable audio stream"));
            }
        }
    };

    let protocol = selected
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_hls = protocol.starts_with("m3u8") || url.contains(".m3u8") || url.contains("/hls_");
    let ext = selected
        .get("ext")
        .and_then(Value::as_str)
        .map(str::to_string);
    let acodec = selected.get("acodec").and_then(Value::as_str);
    let codec = friendly_codec(acodec, ext.as_deref());
    let bitrate_kbps = selected
        .get("abr")
        .or_else(|| selected.get("tbr"))
        .and_then(Value::as_f64)
        .map(|v| v.round() as i64)
        .filter(|&v| v > 0);
    let sample_rate_hz = selected.get("asr").and_then(Value::as_i64).filter(|&v| v > 0);
    let headers = extract_sanitized_headers(selected.get("http_headers"), root.get("http_headers"));
    let mime_type = Some(mime_type_for(ext.as_deref(), is_hls));
    let transport = if is_hls {
        Some("hls".to_string())
    } else {
        None
    };
    let quality_label = match (bitrate_kbps, codec.as_deref()) {
        (Some(kbps), Some(c)) => format!("yt-dlp {kbps} kbps {c}"),
        (Some(kbps), None) => format!("yt-dlp {kbps} kbps"),
        (None, Some(c)) => format!("yt-dlp {c}"),
        (None, None) => "yt-dlp Audio".to_string(),
    };

    Ok(ResolvedSourceStream {
        source_id: "ytdlp".to_string(),
        source_name: "yt-dlp".to_string(),
        track_id: video_id.to_string(),
        url,
        headers,
        mime_type,
        format: ext,
        codec,
        bitrate_kbps,
        sample_rate_hz,
        bit_depth: None,
        lossless: false,
        transport,
        hi_res: false,
        dolby_atmos: false,
        quality_label: Some(quality_label),
    })
}

pub async fn resolve_video_stream(
    http: &reqwest::Client,
    video_id: &str,
    auto_install: bool,
) -> Result<ResolvedSourceStream> {
    if !is_valid_youtube_video_id(video_id) {
        return Err(anyhow!("Invalid YouTube video ID"));
    }
    let bin = match find_binary() {
        Some((path, _)) => path,
        None if auto_install => ensure_binary(http, false).await?,
        None => return Err(anyhow!("yt-dlp is not installed")),
    };

    let watch_url = format!("https://www.youtube.com/watch?v={video_id}");
    let mut cmd = command_no_window(&bin);
    cmd.args([
        "--no-playlist",
        "--no-warnings",
        "--no-call-home",
        "--skip-download",
        "--dump-single-json",
        "-f",
        FORMAT_SELECTOR,
        "--socket-timeout",
        "10",
        "--",
        &watch_url,
    ]);

    let output = tokio::time::timeout(EXTRACT_TIMEOUT, cmd.output())
        .await
        .map_err(|_| anyhow!("yt-dlp extraction timed out"))??;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim().lines().last().unwrap_or("unknown error");
        return Err(anyhow!("yt-dlp failed: {detail}"));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_ytdlp_stream_json(video_id, &stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_youtube_video_ids() {
        assert!(is_valid_youtube_video_id("dQw4w9WgXcQ"));
        assert!(is_valid_youtube_video_id("Abc_123-xyz"));
        assert!(is_valid_youtube_video_id("-tKVN2mAKRI"));
        assert!(!is_valid_youtube_video_id("short"));
        assert!(!is_valid_youtube_video_id("toolongvideoid123"));
        assert!(!is_valid_youtube_video_id("bad$char123"));
        assert!(!is_valid_youtube_video_id("has space11"));
    }

    #[test]
    fn selects_highest_bitrate_progressive_audio_over_video_and_dash() {
        let payload = serde_json::json!({
            "formats": [
                {
                    "url": "https://cdn.example/video.mp4",
                    "protocol": "https",
                    "vcodec": "avc1",
                    "acodec": "mp4a.40.2",
                    "abr": 256,
                    "ext": "mp4"
                },
                {
                    "url": "https://cdn.example/hls.m3u8",
                    "protocol": "m3u8_native",
                    "vcodec": "none",
                    "acodec": "mp4a.40.2",
                    "abr": 192,
                    "ext": "mp4"
                },
                {
                    "url": "https://cdn.example/audio128.m4a",
                    "protocol": "https",
                    "vcodec": "none",
                    "acodec": "mp4a.40.2",
                    "abr": 128,
                    "asr": 44100,
                    "ext": "m4a"
                },
                {
                    "url": "https://cdn.example/audio160.webm",
                    "protocol": "https",
                    "vcodec": "none",
                    "acodec": "opus",
                    "abr": 160,
                    "asr": 48000,
                    "ext": "webm"
                },
                {
                    "url": "https://cdn.example/dash.mpd",
                    "protocol": "http_dash_segments",
                    "vcodec": "none",
                    "acodec": "opus",
                    "abr": 200,
                    "ext": "webm"
                }
            ]
        });
        let stream = parse_ytdlp_stream_json("dQw4w9WgXcQ", &payload.to_string()).unwrap();
        assert_eq!(stream.source_id, "ytdlp");
        assert_eq!(stream.url, "https://cdn.example/audio160.webm");
        assert_eq!(stream.codec.as_deref(), Some("Opus"));
        assert_eq!(stream.bitrate_kbps, Some(160));
        assert_eq!(stream.mime_type.as_deref(), Some("audio/webm"));
        assert_eq!(stream.transport, None);
    }

    #[test]
    fn falls_back_to_hls_m3u8_when_no_progressive_audio_exists() {
        let payload = serde_json::json!({
            "formats": [
                {
                    "url": "https://cdn.example/audio.m3u8",
                    "protocol": "m3u8_native",
                    "vcodec": "none",
                    "acodec": "mp4a.40.2",
                    "abr": 128,
                    "ext": "mp4"
                }
            ]
        });
        let stream = parse_ytdlp_stream_json("dQw4w9WgXcQ", &payload.to_string()).unwrap();
        assert_eq!(stream.url, "https://cdn.example/audio.m3u8");
        assert_eq!(stream.transport.as_deref(), Some("hls"));
        assert_eq!(stream.mime_type.as_deref(), Some("application/vnd.apple.mpegurl"));
    }

    #[test]
    fn sanitizes_conflicting_http_headers() {
        let payload = serde_json::json!({
            "http_headers": {
                "User-Agent": "CustomUA/1.0",
                "Host": "rr1.googlevideo.com",
                "Range": "bytes=0-10",
                "Content-Length": "999",
                "Accept-Encoding": "gzip",
                "Connection": "keep-alive",
                "Referer": "https://www.youtube.com/"
            },
            "formats": [
                {
                    "url": "https://cdn.example/audio.m4a",
                    "protocol": "https",
                    "vcodec": "none",
                    "acodec": "mp4a.40.2",
                    "ext": "m4a"
                }
            ]
        });
        let stream = parse_ytdlp_stream_json("dQw4w9WgXcQ", &payload.to_string()).unwrap();
        assert_eq!(stream.headers.get("User-Agent").map(String::as_str), Some("CustomUA/1.0"));
        assert_eq!(stream.headers.get("Referer").map(String::as_str), Some("https://www.youtube.com/"));
        assert!(!stream.headers.contains_key("Host"));
        assert!(!stream.headers.contains_key("Range"));
        assert!(!stream.headers.contains_key("Content-Length"));
        assert!(!stream.headers.contains_key("Accept-Encoding"));
        assert!(!stream.headers.contains_key("Connection"));
    }

    #[test]
    fn rejects_payload_without_playable_audio() {
        let payload = serde_json::json!({
            "formats": [
                {
                    "url": "https://cdn.example/video.mp4",
                    "protocol": "https",
                    "vcodec": "avc1",
                    "acodec": "none"
                }
            ]
        });
        assert!(parse_ytdlp_stream_json("dQw4w9WgXcQ", &payload.to_string()).is_err());
    }

    #[test]
    fn selects_muxed_hls_for_live_broadcast_when_audio_only_missing() {
        let payload = serde_json::json!({
            "is_live": true,
            "formats": [
                {
                    "url": "https://cdn.example/live-720.m3u8",
                    "protocol": "m3u8_native",
                    "vcodec": "avc1.4d401f",
                    "acodec": "mp4a.40.2",
                    "abr": 128,
                    "height": 720,
                    "ext": "mp4"
                },
                {
                    "url": "https://cdn.example/live-240.m3u8",
                    "protocol": "m3u8_native",
                    "vcodec": "avc1.4d4015",
                    "acodec": "mp4a.40.2",
                    "abr": 128,
                    "height": 240,
                    "ext": "mp4"
                }
            ]
        });
        let stream = parse_ytdlp_stream_json("0uaZ30NEHLU", &payload.to_string()).unwrap();
        assert_eq!(stream.url, "https://cdn.example/live-240.m3u8");
        assert_eq!(stream.transport.as_deref(), Some("hls"));
        assert_eq!(stream.mime_type.as_deref(), Some("application/vnd.apple.mpegurl"));
    }
}
