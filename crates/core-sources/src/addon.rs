use crate::model::{
    addon_has_lossless_capability, AddonHealthStatus, AddonProbeResult, ResolvedSourceStream,
    SourceCandidateTrack, StreamQualityTier,
};
use anyhow::{anyhow, Result};
use core_auth::{StoredAddonConfig, StoredAddonQualityOption};
use parking_lot::Mutex;
use regex::Regex;
use reqwest::header::{LOCATION, RETRY_AFTER};
use reqwest::StatusCode;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

const PROBE_TIMEOUT_SECS: u64 = 25;
const STREAM_TIMEOUT_SECS: u64 = 45;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_REDIRECTS: usize = 3;
const MAX_RATE_LIMIT_RETRIES: u32 = 2;
const BACKOFF_BASE_MS: u64 = 500;
const BACKOFF_CAP_MS: u64 = 8_000;
const SEARCH_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const STREAM_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_CACHE_ENTRIES: usize = 128;

const SELF_DESCRIBING_CONTAINERS: &[&str] = &["flac", "wav", "mp3", "aiff"];
const KNOWN_AUDIO_CODECS: &[&str] = &[
    "flac", "alac", "wav", "aiff", "mp3", "aac", "he-aac", "m4a", "mp4", "opus", "ogg", "webm",
    "eac3-joc", "ec-3",
];

#[derive(Clone)]
struct CacheEntry<T> {
    value: T,
    expires_at: Instant,
}

#[derive(Default)]
pub struct AddonRuntimeCache {
    quiet_until: Mutex<HashMap<String, Instant>>,
    searches: Mutex<HashMap<String, CacheEntry<Vec<SourceCandidateTrack>>>>,
    streams: Mutex<HashMap<String, CacheEntry<ResolvedSourceStream>>>,
}

impl AddonRuntimeCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear_all(&self) {
        self.searches.lock().clear();
        self.streams.lock().clear();
    }

    fn wait_duration(&self, base_url: &str) -> Option<Duration> {
        let now = Instant::now();
        let guard = self.quiet_until.lock();
        guard
            .get(base_url)
            .and_then(|until| until.checked_duration_since(now))
    }

    fn note_quiet_for(&self, base_url: &str, delay: Duration) {
        let until = Instant::now() + delay;
        let mut guard = self.quiet_until.lock();
        guard
            .entry(base_url.to_string())
            .and_modify(|existing| {
                if *existing < until {
                    *existing = until;
                }
            })
            .or_insert(until);
    }

    fn get_search(&self, key: &str) -> Option<Vec<SourceCandidateTrack>> {
        let now = Instant::now();
        let mut guard = self.searches.lock();
        if let Some(entry) = guard.get(key) {
            if entry.expires_at > now {
                return Some(entry.value.clone());
            }
        }
        guard.remove(key);
        None
    }

    fn put_search(&self, key: String, value: Vec<SourceCandidateTrack>) {
        let mut guard = self.searches.lock();
        if guard.len() >= MAX_CACHE_ENTRIES {
            let now = Instant::now();
            guard.retain(|_, v| v.expires_at > now);
            if guard.len() >= MAX_CACHE_ENTRIES {
                guard.clear();
            }
        }
        guard.insert(
            key,
            CacheEntry {
                value,
                expires_at: Instant::now() + SEARCH_CACHE_TTL,
            },
        );
    }

    fn get_stream(&self, key: &str) -> Option<ResolvedSourceStream> {
        let now = Instant::now();
        let mut guard = self.streams.lock();
        if let Some(entry) = guard.get(key) {
            if entry.expires_at > now {
                return Some(entry.value.clone());
            }
        }
        guard.remove(key);
        None
    }

    fn put_stream(&self, key: String, value: ResolvedSourceStream) {
        let mut guard = self.streams.lock();
        if guard.len() >= MAX_CACHE_ENTRIES {
            let now = Instant::now();
            guard.retain(|_, v| v.expires_at > now);
            if guard.len() >= MAX_CACHE_ENTRIES {
                guard.clear();
            }
        }
        guard.insert(
            key,
            CacheEntry {
                value,
                expires_at: Instant::now() + STREAM_CACHE_TTL,
            },
        );
    }
}

fn no_redirect_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn khz_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(\d+(?:\.\d+)?)\s*khz").expect("valid khz regex"))
}

fn bit_depth_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(\d{1,2})\s*-?\s*bit").expect("valid bit depth regex"))
}

fn kbps_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(\d{2,4})\s*kbps").expect("valid kbps regex"))
}

fn hires_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)hi[-_ ]?res|24[-_ ]?bit").expect("valid hires regex"))
}

fn atmos_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)atmos|dolby|eac3[_-]?joc|ec-?3").expect("valid atmos regex")
    })
}

fn atmos_off_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(0|false|off|no|none|never|stereo)$").expect("valid atmos off regex")
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawManifest {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    resources: Vec<serde_json::Value>,
    #[serde(default)]
    settings: Vec<RawSetting>,
    #[serde(default)]
    allow_downloads: Option<serde_json::Value>,
    #[serde(default)]
    check_valid_lossless: Option<serde_json::Value>,
    #[serde(default)]
    search_metadata: Option<serde_json::Value>,
    #[serde(default)]
    bitchord_auth: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSetting {
    #[serde(default)]
    key: String,
    #[serde(default)]
    default: Option<serde_json::Value>,
    #[serde(default)]
    options: Vec<RawSettingOption>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawSettingOption {
    Str(String),
    Obj {
        value: serde_json::Value,
        #[serde(default)]
        label: Option<String>,
        #[serde(default)]
        name: Option<String>,
    },
}

fn json_flag_bool(val: Option<&serde_json::Value>, default: bool) -> bool {
    match val {
        Some(serde_json::Value::Bool(b)) => *b,
        Some(serde_json::Value::Number(n)) => n.as_f64().unwrap_or(1.0) != 0.0,
        Some(serde_json::Value::String(s)) => match s.trim().to_ascii_lowercase().as_str() {
            "0" | "false" | "no" | "off" => false,
            "1" | "true" | "yes" | "on" => true,
            other => other.parse::<f64>().map(|v| v != 0.0).unwrap_or(default),
        },
        _ => default,
    }
}

fn json_scalar_string(val: &serde_json::Value) -> Option<String> {
    match val {
        serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn json_f64(val: Option<&serde_json::Value>) -> Option<f64> {
    match val? {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|n| n.is_finite() && *n > 0.0)
}

fn is_encrypted_value(val: Option<&serde_json::Value>) -> bool {
    match val {
        None | Some(serde_json::Value::Null) => false,
        Some(serde_json::Value::Bool(b)) => *b,
        Some(serde_json::Value::String(s)) => {
            let trimmed = s.trim();
            !trimmed.is_empty()
                && !trimmed.eq_ignore_ascii_case("false")
                && !trimmed.eq_ignore_ascii_case("none")
        }
        _ => false,
    }
}

/// Rejects malformed URLs and doubled-origin proxy/CDN URLs embedded in path segments.
pub fn is_malformed_stream_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return true;
    };
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return true;
    }
    let path_lower = parsed.path().to_ascii_lowercase();
    path_lower.contains("http://") || path_lower.contains("https://")
}

fn normalize_transport(
    manifest: Option<&str>,
    media_type: Option<&str>,
    format: Option<&str>,
    url: &str,
) -> Option<String> {
    let classify = |raw: &str| -> Option<&'static str> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "hls" | "m3u8" | "application/x-mpegurl" | "application/vnd.apple.mpegurl" => {
                Some("hls")
            }
            "dash" | "mpd" | "application/dash+xml" => Some("dash"),
            "none" => None,
            _ => None,
        }
    };

    if let Some(m) = manifest.filter(|s| !s.trim().is_empty()) {
        if m.trim().eq_ignore_ascii_case("none") {
            return None;
        }
        if let Some(t) = classify(m) {
            return Some(t.to_string());
        }
    }
    if let Some(t) = media_type.and_then(classify) {
        return Some(t.to_string());
    }
    if let Some(t) = format.and_then(classify) {
        return Some(t.to_string());
    }

    let clean_url = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if clean_url.ends_with(".m3u8") {
        return Some("hls".to_string());
    }
    if clean_url.ends_with(".mpd") {
        return Some("dash".to_string());
    }
    None
}

fn normalize_sample_rate_hz(raw: Option<f64>, quality_text: &str) -> Option<i64> {
    if let Some(val) = raw.filter(|v| *v > 0.0) {
        let hz = if val < 1000.0 { val * 1000.0 } else { val };
        return Some(hz.round() as i64);
    }
    khz_regex()
        .captures(quality_text)
        .and_then(|caps| caps.get(1))
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .filter(|v| *v > 0.0)
        .map(|khz| (khz * 1000.0).round() as i64)
}

fn normalize_bit_depth(raw: Option<f64>, quality_text: &str) -> Option<i64> {
    if let Some(val) = raw.filter(|v| *v > 0.0) {
        return Some(val.round() as i64);
    }
    bit_depth_regex()
        .captures(quality_text)
        .and_then(|caps| caps.get(1))
        .and_then(|m| m.as_str().parse::<i64>().ok())
        .filter(|bits| (8..=32).contains(bits))
}

fn normalize_bitrate_kbps(raw: Option<f64>, quality_text: &str) -> Option<i64> {
    if let Some(val) = raw.filter(|v| *v > 0.0) {
        let kbps = if val > 3000.0 { val / 1000.0 } else { val };
        return Some(kbps.round() as i64);
    }
    kbps_regex()
        .captures(quality_text)
        .and_then(|caps| caps.get(1))
        .and_then(|m| m.as_str().parse::<i64>().ok())
        .filter(|kbps| (8..=10_000).contains(kbps))
}

fn quality_text_implies_lossless(text: &str) -> bool {
    let upper = text.to_ascii_uppercase();
    [
        "LOSSLESS", "FLAC", "ALAC", "HI-RES", "HI_RES", "HIRES", "24-BIT", "16-BIT", "WAV", "AIFF",
    ]
    .iter()
    .any(|needle| upper.contains(needle))
}

fn infer_codec(
    stated_codec: Option<&str>,
    stated_container: Option<&str>,
    mime_type: Option<&str>,
    quality_text: &str,
    dolby_atmos: bool,
    url: &str,
) -> Option<String> {
    if let Some(c) = stated_codec
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|c| KNOWN_AUDIO_CODECS.contains(&c.as_str()))
    {
        return Some(c);
    }
    if let Some(container) = stated_container
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|c| SELF_DESCRIBING_CONTAINERS.contains(&c.as_str()))
    {
        return Some(container);
    }
    if dolby_atmos {
        return Some("eac3-joc".to_string());
    }
    if let Some(sub) = mime_type
        .and_then(|m| m.rsplit('/').next())
        .and_then(|s| s.split(';').next())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|c| KNOWN_AUDIO_CODECS.contains(&c.as_str()))
    {
        return Some(sub);
    }
    if quality_text_implies_lossless(quality_text) {
        return Some("flac".to_string());
    }
    let clean = url.split('?').next().unwrap_or(url);
    clean
        .rsplit('.')
        .next()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|c| KNOWN_AUDIO_CODECS.contains(&c.as_str()))
}

pub fn normalize_base_url(raw: &str) -> Result<String> {
    let mut trimmed = raw.trim().trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        return Err(anyhow!("Enter an addon URL"));
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        trimmed = format!("https://{trimmed}");
    }
    let mut parsed =
        Url::parse(&trimmed).map_err(|_| anyhow!("BitChord could not tell what that link is"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow!("Addon URL must use http:// or https://"));
    }
    if parsed.path().to_ascii_lowercase().ends_with("/manifest.json") {
        let stripped = parsed.path()[..parsed.path().len() - "/manifest.json".len()].to_string();
        parsed.set_path(if stripped.is_empty() { "/" } else { &stripped });
    } else if parsed.path().to_ascii_lowercase().ends_with(".json") {
        let new_path = parsed.path().rsplit_once('/').map(|(parent, _)| {
            if parent.is_empty() {
                "/".to_string()
            } else {
                parent.to_string()
            }
        });
        if let Some(p) = new_path {
            parsed.set_path(&p);
        }
    }
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

pub fn manifest_url(base_url: &str) -> String {
    format!("{}/manifest.json", base_url.trim_end_matches('/'))
}

fn display_host(base_url: &str) -> String {
    Url::parse(base_url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| base_url.to_string())
}

fn match_tier_option(tier: StreamQualityTier, options: &[StoredAddonQualityOption]) -> Option<String> {
    if options.is_empty() {
        return None;
    }
    let wire = tier.as_wire_tier();
    if let Some(exact) = options.iter().find(|o| o.value.eq_ignore_ascii_case(wire)) {
        return Some(exact.value.clone());
    }
    let keywords: &[&str] = match tier {
        StreamQualityTier::Low => &["low", "96", "128", "min"],
        StreamQualityTier::High => &["high", "320", "normal", "standard"],
        StreamQualityTier::Lossless => &[],
    };
    if !keywords.is_empty() {
        if let Some(found) = options.iter().find(|o| {
            let lower = o.value.to_ascii_lowercase();
            keywords.iter().any(|word| lower.contains(word))
        }) {
            return Some(found.value.clone());
        }
    }
    options.first().map(|o| o.value.clone())
}

fn apply_addon_query_params(
    url: &mut Url,
    config: &StoredAddonConfig,
    tier: StreamQualityTier,
    stereo_only: bool,
) {
    let mut params: Vec<(String, String)> = Vec::new();
    let mut declared_atmos: Option<String> = None;

    for (k, v) in &config.default_settings {
        if k == "quality" {
            continue;
        }
        if k == "atmos" {
            declared_atmos = Some(v.clone());
            continue;
        }
        params.push((k.clone(), v.clone()));
    }

    let chosen_quality = match tier {
        StreamQualityTier::Lossless => config
            .picked_quality
            .as_deref()
            .filter(|q| {
                !q.trim().is_empty()
                    && (config.quality_options.is_empty()
                        || config.quality_options.iter().any(|o| o.value == *q))
            })
            .map(str::to_string)
            .or_else(|| config.quality_options.first().map(|o| o.value.clone()))
            .unwrap_or_else(|| tier.as_wire_tier().to_string()),
        StreamQualityTier::High | StreamQualityTier::Low => {
            match_tier_option(tier, &config.quality_options)
                .unwrap_or_else(|| tier.as_wire_tier().to_string())
        }
    };
    params.push(("quality".to_string(), chosen_quality));

    if stereo_only {
        if let Some(def) = declared_atmos {
            let pinned = if atmos_off_regex().is_match(&def) {
                def
            } else if def.eq_ignore_ascii_case("true") {
                "false".to_string()
            } else {
                "0".to_string()
            };
            params.push(("atmos".to_string(), pinned));
        }
    } else if let Some(def) = declared_atmos {
        params.push(("atmos".to_string(), def));
    }

    let mut pairs = url.query_pairs_mut();
    for (k, v) in params {
        pairs.append_pair(&k, &v);
    }
}

fn retry_after_delay(header: Option<&str>, attempt: u32) -> Duration {
    let stated_ms = header
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|secs| (secs * 1000.0).round() as u64);
    let backoff_ms = BACKOFF_BASE_MS.saturating_mul(1u64 << attempt.min(10));
    let clamped = stated_ms
        .unwrap_or(backoff_ms)
        .clamp(BACKOFF_BASE_MS, BACKOFF_CAP_MS);
    Duration::from_millis(clamped)
}

async fn read_bounded_text(mut resp: reqwest::Response, max_bytes: usize) -> Result<String> {
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(anyhow!("Addon response exceeded {} bytes limit", max_bytes));
        }
        buf.extend_from_slice(&chunk);
    }
    let text = String::from_utf8(buf).map_err(|_| anyhow!("Addon returned non-UTF-8 response"))?;
    if text.trim().is_empty() {
        return Err(anyhow!("Empty response"));
    }
    Ok(text)
}

async fn send_addon_request(
    _http: &reqwest::Client,
    cache: Option<&AddonRuntimeCache>,
    base_url: &str,
    url: Url,
    timeout_secs: u64,
) -> Result<reqwest::Response> {
    let client = no_redirect_client();
    let user_agent = format!("BitChord/{}", env!("CARGO_PKG_VERSION"));
    let mut current_url = url;
    let mut attempt: u32 = 0;
    let mut redirects: usize = 0;

    loop {
        if let Some(wait) = cache.and_then(|c| c.wait_duration(base_url)) {
            tokio::time::sleep(wait).await;
        }

        let resp = client
            .get(current_url.clone())
            .timeout(Duration::from_secs(timeout_secs))
            .header("Accept", "application/json")
            .header("User-Agent", &user_agent)
            .send()
            .await?;

        let status = resp.status();
        if status.is_redirection() {
            redirects += 1;
            if redirects > MAX_REDIRECTS {
                return Err(anyhow!("Addon redirected too many times"));
            }
            let location = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| anyhow!("Addon redirect without a usable Location"))?;
            let next = current_url
                .join(location)
                .map_err(|_| anyhow!("Addon redirect target is invalid"))?;
            if !matches!(next.scheme(), "http" | "https") {
                return Err(anyhow!("Addon redirected to an unsupported scheme"));
            }
            current_url = next;
            continue;
        }

        if status == StatusCode::TOO_MANY_REQUESTS {
            if attempt >= MAX_RATE_LIMIT_RETRIES {
                return Err(anyhow!("This addon is rate limiting BitChord (HTTP 429)"));
            }
            let wait = retry_after_delay(
                resp.headers()
                    .get(RETRY_AFTER)
                    .and_then(|v| v.to_str().ok()),
                attempt,
            );
            if let Some(c) = cache {
                c.note_quiet_for(base_url, wait);
            } else {
                tokio::time::sleep(wait).await;
            }
            attempt += 1;
            continue;
        }

        return Ok(resp);
    }
}

fn parse_manifest_into_config(
    raw_json: &str,
    base_url: &str,
    existing: Option<&StoredAddonConfig>,
) -> Result<StoredAddonConfig> {
    let manifest: RawManifest =
        serde_json::from_str(raw_json).map_err(|_| anyhow!("Manifest JSON is malformed"))?;

    let mut resources: Vec<String> = Vec::new();
    for item in &manifest.resources {
        match item {
            serde_json::Value::String(s) => resources.push(s.to_ascii_lowercase()),
            serde_json::Value::Object(obj) => {
                if let Some(name) = obj.get("name").and_then(|v| v.as_str()) {
                    resources.push(name.to_ascii_lowercase());
                }
            }
            _ => {}
        }
    }
    if !resources.is_empty() && !resources.iter().any(|r| r == "search") {
        return Err(anyhow!("Addon manifest must declare the search resource"));
    }

    let mut quality_options: Vec<StoredAddonQualityOption> = Vec::new();
    let mut default_settings: HashMap<String, String> = HashMap::new();
    let mut quality_default: Option<String> = None;

    for setting in manifest.settings {
        if setting.key.trim().is_empty() {
            continue;
        }
        if setting.key == "quality" {
            for opt in setting.options {
                match opt {
                    RawSettingOption::Str(v) if !v.trim().is_empty() => {
                        if !quality_options.iter().any(|o| o.value == v) {
                            quality_options.push(StoredAddonQualityOption {
                                value: v.clone(),
                                label: v,
                            });
                        }
                    }
                    RawSettingOption::Obj { value, label, name } => {
                        if let Some(val) = json_scalar_string(&value) {
                            if !quality_options.iter().any(|o| o.value == val) {
                                let lbl = label
                                    .or(name)
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or_else(|| val.clone());
                                quality_options
                                    .push(StoredAddonQualityOption { value: val, label: lbl });
                            }
                        }
                    }
                    _ => {}
                }
            }
            quality_default = setting.default.as_ref().and_then(json_scalar_string);
        } else if let Some(def) = setting.default.as_ref().and_then(json_scalar_string) {
            default_settings.insert(setting.key, def);
        }
    }

    let picked_quality = existing
        .and_then(|prev| prev.picked_quality.clone())
        .filter(|prev| quality_options.iter().any(|o| &o.value == prev))
        .or(quality_default)
        .filter(|def| quality_options.is_empty() || quality_options.iter().any(|o| &o.value == def))
        .or_else(|| quality_options.first().map(|o| o.value.clone()));

    let name = if !manifest.name.trim().is_empty() {
        manifest.name.trim().to_string()
    } else if !manifest.id.trim().is_empty() {
        manifest.id.trim().to_string()
    } else {
        display_host(base_url)
    };

    Ok(StoredAddonConfig {
        id: existing
            .map(|e| e.id.clone())
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| format!("addon:{}", Uuid::new_v4().simple())),
        name,
        base_url: base_url.to_string(),
        enabled: existing.map(|e| e.enabled).unwrap_or(true),
        picked_quality,
        quality_options,
        allow_downloads: json_flag_bool(manifest.allow_downloads.as_ref(), true),
        check_valid_lossless: json_flag_bool(manifest.check_valid_lossless.as_ref(), false),
        search_metadata: json_flag_bool(manifest.search_metadata.as_ref(), false),
        bitchord_auth: json_flag_bool(manifest.bitchord_auth.as_ref(), false),
        version: manifest.version,
        default_settings,
    })
}

pub async fn identify_and_probe(
    http: &reqwest::Client,
    raw_url: &str,
    existing: Option<&StoredAddonConfig>,
) -> Result<AddonProbeResult> {
    let base_url = normalize_base_url(raw_url)?;
    let trimmed = raw_url.trim();
    let explicit_doc = trimmed
        .split('?')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase()
        .ends_with(".json");

    let mut attempts = Vec::new();
    if explicit_doc {
        let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            trimmed.to_string()
        } else {
            format!("https://{trimmed}")
        };
        attempts.push(with_scheme);
    }
    let std_manifest = manifest_url(&base_url);
    if !attempts.contains(&std_manifest) {
        attempts.push(std_manifest);
    }

    let mut parsed_config: Option<StoredAddonConfig> = None;
    let mut last_err: Option<String> = None;

    for candidate in attempts {
        let Ok(parsed_url) = Url::parse(&candidate) else {
            continue;
        };
        match send_addon_request(http, None, &base_url, parsed_url, PROBE_TIMEOUT_SECS).await {
            Ok(resp) if resp.status().is_success() => {
                match read_bounded_text(resp, MAX_RESPONSE_BYTES).await {
                    Ok(text) => match parse_manifest_into_config(&text, &base_url, existing) {
                        Ok(cfg) => {
                            parsed_config = Some(cfg);
                            break;
                        }
                        Err(err) => last_err = Some(err.to_string()),
                    },
                    Err(err) => last_err = Some(err.to_string()),
                }
            }
            Ok(resp) => {
                last_err = Some(format!("HTTP {}", resp.status().as_u16()));
            }
            Err(err) => {
                last_err = Some(err.to_string());
            }
        }
    }

    let config = match parsed_config {
        Some(cfg) => cfg,
        None => {
            let mut probe_url = Url::parse(&format!("{base_url}/search"))?;
            probe_url.query_pairs_mut().append_pair("q", "music");
            let resp = send_addon_request(http, None, &base_url, probe_url, PROBE_TIMEOUT_SECS)
                .await
                .map_err(|_| {
                    anyhow!(last_err
                        .clone()
                        .unwrap_or_else(|| "BitChord could not tell what that link is".to_string()))
                })?;
            if !resp.status().is_success() {
                return Err(anyhow!(last_err
                    .unwrap_or_else(|| format!("HTTP {}", resp.status().as_u16()))));
            }
            let text = read_bounded_text(resp, MAX_RESPONSE_BYTES).await?;
            parse_search_json(&text, "probe", &display_host(&base_url))
                .map_err(|_| anyhow!("BitChord could not tell what that link is"))?;
            StoredAddonConfig {
                id: existing
                    .map(|e| e.id.clone())
                    .filter(|id| !id.is_empty())
                    .unwrap_or_else(|| format!("addon:{}", Uuid::new_v4().simple())),
                name: display_host(&base_url),
                base_url,
                enabled: existing.map(|e| e.enabled).unwrap_or(true),
                picked_quality: existing.and_then(|e| e.picked_quality.clone()),
                quality_options: existing
                    .map(|e| e.quality_options.clone())
                    .unwrap_or_default(),
                allow_downloads: existing.map(|e| e.allow_downloads).unwrap_or(true),
                check_valid_lossless: existing.map(|e| e.check_valid_lossless).unwrap_or(false),
                search_metadata: existing.map(|e| e.search_metadata).unwrap_or(false),
                bitchord_auth: false,
                version: String::new(),
                default_settings: HashMap::new(),
            }
        }
    };

    let health = probe_addon(http, &config).await;
    Ok(AddonProbeResult { config, health })
}

pub async fn probe_addon(http: &reqwest::Client, config: &StoredAddonConfig) -> AddonHealthStatus {
    let Ok(mut url) = Url::parse(&format!("{}/search", config.base_url.trim_end_matches('/')))
    else {
        return AddonHealthStatus::Rejected {
            reason: "Invalid addon URL".to_string(),
        };
    };
    url.query_pairs_mut().append_pair("q", "music");
    apply_addon_query_params(&mut url, config, StreamQualityTier::Lossless, true);

    let started = Instant::now();
    match send_addon_request(http, None, &config.base_url, url, PROBE_TIMEOUT_SECS).await {
        Ok(resp) => {
            let status = resp.status();
            let latency_ms = started.elapsed().as_millis() as u64;
            if status.is_success() {
                let capability = if addon_has_lossless_capability(config) {
                    "Lossless"
                } else {
                    "HTTP Addon"
                };
                AddonHealthStatus::Ok {
                    detail: format!("{capability} · {latency_ms} ms"),
                    latency_ms,
                }
            } else if status.is_client_error() {
                AddonHealthStatus::Rejected {
                    reason: format!("HTTP {}", status.as_u16()),
                }
            } else {
                AddonHealthStatus::Unreachable {
                    reason: format!("HTTP {}", status.as_u16()),
                }
            }
        }
        Err(err) => AddonHealthStatus::Unreachable {
            reason: err.to_string(),
        },
    }
}

fn parse_search_json(
    raw: &str,
    source_id: &str,
    source_name: &str,
) -> Result<Vec<SourceCandidateTrack>> {
    let value: serde_json::Value = serde_json::from_str(raw)?;
    let items = if let Some(arr) = value.as_array() {
        arr
    } else if let Some(arr) = value.get("tracks").and_then(|v| v.as_array()) {
        arr
    } else if let Some(arr) = value.get("results").and_then(|v| v.as_array()) {
        arr
    } else if let Some(arr) = value.get("items").and_then(|v| v.as_array()) {
        arr
    } else {
        return Err(anyhow!("Unexpected addon search response shape"));
    };

    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .or_else(|| obj.get("trackId"))
            .and_then(json_scalar_string);
        let title = obj
            .get("title")
            .or_else(|| obj.get("name"))
            .and_then(|v| v.as_str())
            .map(str::trim);
        let (Some(id), Some(title)) = (id, title) else {
            continue;
        };
        if title.is_empty() {
            continue;
        }
        let artist = obj
            .get("artist")
            .or_else(|| obj.get("artistsText"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                obj.get("artists").and_then(|v| v.as_array()).map(|arr| {
                    arr.iter()
                        .filter_map(|a| {
                            a.as_str()
                                .or_else(|| a.get("name").and_then(|n| n.as_str()))
                        })
                        .collect::<Vec<_>>()
                        .join(", ")
                })
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Unknown artist".to_string());

        let album = obj
            .get("album")
            .and_then(|v| {
                v.as_str()
                    .or_else(|| v.get("name").and_then(|n| n.as_str()))
            })
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let duration_sec = obj
            .get("durationSec")
            .or_else(|| obj.get("duration"))
            .and_then(|v| {
                v.as_f64()
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
            })
            .filter(|d| d.is_finite() && *d >= 0.0)
            .map(|d| {
                if d > 36000.0 {
                    (d / 1000.0).round() as i64
                } else {
                    d.round() as i64
                }
            });

        let format = obj
            .get("format")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let codec = obj
            .get("codec")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let audio_quality = obj
            .get("audioQuality")
            .or_else(|| obj.get("quality"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let audio_mode = obj
            .get("audioMode")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let audio_modes = obj
            .get("audioModes")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();

        let quality_text = format!(
            "{} {} {}",
            audio_quality,
            format.as_deref().unwrap_or(""),
            codec.as_deref().unwrap_or("")
        );
        let atmos_text = format!("{quality_text} {audio_mode} {audio_modes}");
        let dolby_atmos =
            obj.get("atmos").and_then(|v| v.as_bool()).unwrap_or(false)
                || atmos_regex().is_match(&atmos_text);
        let hi_res = !dolby_atmos && hires_regex().is_match(&quality_text);
        let lossless = obj
            .get("lossless")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| !dolby_atmos && quality_text_implies_lossless(&quality_text));

        let inline_stream_url = obj
            .get("streamURL")
            .or_else(|| obj.get("streamUrl"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|u| !u.is_empty() && !is_malformed_stream_url(u))
            .map(str::to_string);

        let transport = inline_stream_url
            .as_deref()
            .and_then(|u| normalize_transport(None, None, format.as_deref(), u));

        let sample_rate_hz = normalize_sample_rate_hz(
            json_f64(obj.get("sampleRateHz").or_else(|| obj.get("sampleRate"))),
            &quality_text,
        );
        let bit_depth = normalize_bit_depth(json_f64(obj.get("bitDepth")), &quality_text);
        let bitrate_kbps = normalize_bitrate_kbps(
            json_f64(obj.get("bitrateKbps").or_else(|| obj.get("bitrate"))),
            &quality_text,
        );

        out.push(SourceCandidateTrack {
            id,
            source_id: source_id.to_string(),
            source_name: source_name.to_string(),
            title: title.to_string(),
            artist,
            album,
            duration_sec,
            explicit: obj.get("explicit").and_then(|v| v.as_bool()).unwrap_or(false),
            artwork_url: obj
                .get("artworkUrl")
                .or_else(|| obj.get("artworkURL"))
                .or_else(|| obj.get("albumArtworkURL"))
                .or_else(|| obj.get("albumArtworkUrl"))
                .or_else(|| obj.get("cover"))
                .or_else(|| obj.get("thumbnail"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            stream_url: inline_stream_url,
            resolver_url: None,
            headers: HashMap::new(),
            mime_type: obj
                .get("mimeType")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            format,
            codec,
            bitrate_kbps,
            sample_rate_hz,
            bit_depth,
            lossless,
            transport,
            hi_res,
            dolby_atmos,
            quality_label: Some(audio_quality.trim().to_string()).filter(|s| !s.is_empty()),
        });
    }
    Ok(out)
}

pub async fn search_addon(
    http: &reqwest::Client,
    config: &StoredAddonConfig,
    query: &str,
    title: Option<&str>,
    artist: Option<&str>,
) -> Result<Vec<SourceCandidateTrack>> {
    search_addon_with_options(
        http,
        None,
        config,
        query,
        title,
        artist,
        StreamQualityTier::Lossless,
    )
    .await
}

pub async fn search_addon_with_options(
    http: &reqwest::Client,
    cache: Option<&AddonRuntimeCache>,
    config: &StoredAddonConfig,
    query: &str,
    title: Option<&str>,
    artist: Option<&str>,
    tier: StreamQualityTier,
) -> Result<Vec<SourceCandidateTrack>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let title_hint = title
        .map(str::trim)
        .filter(|s| config.search_metadata && !s.is_empty() && s.len() <= 200);
    let artist_hint = artist
        .map(str::trim)
        .filter(|s| config.search_metadata && !s.is_empty() && s.len() <= 200);

    let mut url = Url::parse(&format!("{}/search", config.base_url.trim_end_matches('/')))?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("q", trimmed);
        if let Some(t) = title_hint {
            pairs.append_pair("title", t);
        }
        if let Some(a) = artist_hint {
            pairs.append_pair("artist", a);
        }
    }
    apply_addon_query_params(&mut url, config, tier, true);

    let cache_key = format!("{}|{}", config.id, url.as_str());
    if let Some(hit) = cache.and_then(|c| c.get_search(&cache_key)) {
        return Ok(hit);
    }

    let resp = send_addon_request(http, cache, &config.base_url, url, PROBE_TIMEOUT_SECS).await?;
    if !resp.status().is_success() {
        return Err(anyhow!("Addon search HTTP {}", resp.status().as_u16()));
    }
    let body = read_bounded_text(resp, MAX_RESPONSE_BYTES).await?;
    let parsed = parse_search_json(&body, &config.id, &config.name)?;
    if let Some(c) = cache {
        c.put_search(cache_key, parsed.clone());
    }
    Ok(parsed)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStreamPayload {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    stream_url: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    mime_type: Option<String>,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    codec: Option<String>,
    #[serde(default)]
    file_codec: Option<String>,
    #[serde(default)]
    container: Option<String>,
    #[serde(default)]
    container_format: Option<String>,
    #[serde(default)]
    manifest: Option<String>,
    #[serde(default)]
    media_type: Option<String>,
    #[serde(default)]
    encrypted: Option<serde_json::Value>,
    #[serde(default, alias = "bitrate")]
    bitrate_kbps: Option<serde_json::Value>,
    #[serde(default, alias = "sampleRate")]
    sample_rate_hz: Option<serde_json::Value>,
    #[serde(default)]
    bit_depth: Option<serde_json::Value>,
    #[serde(default)]
    quality: Option<String>,
    #[serde(default)]
    stream_quality: Option<String>,
    #[serde(default)]
    audio_quality: Option<String>,
    #[serde(default)]
    audio_mode: Option<String>,
    #[serde(default)]
    audio_modes: Vec<String>,
    #[serde(default)]
    atmos: Option<bool>,
    #[serde(default)]
    lossless: Option<bool>,
    #[serde(default)]
    error: Option<String>,
}

fn fallback_stream_from_row(
    config: &StoredAddonConfig,
    track: &SourceCandidateTrack,
) -> Option<ResolvedSourceStream> {
    let url = track
        .stream_url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty() && !is_malformed_stream_url(u))?
        .to_string();
    let transport = track.transport.clone().or_else(|| {
        normalize_transport(None, None, track.format.as_deref(), &url)
    });
    Some(ResolvedSourceStream {
        source_id: config.id.clone(),
        source_name: config.name.clone(),
        track_id: track.id.clone(),
        url,
        headers: track.headers.clone(),
        mime_type: track.mime_type.clone(),
        format: track.format.clone(),
        codec: track.codec.clone(),
        bitrate_kbps: track.bitrate_kbps,
        sample_rate_hz: track.sample_rate_hz,
        bit_depth: track.bit_depth,
        lossless: track.lossless,
        transport,
        hi_res: track.hi_res,
        dolby_atmos: track.dolby_atmos,
        quality_label: track.quality_label.clone(),
    })
}

pub async fn resolve_addon_stream(
    http: &reqwest::Client,
    config: &StoredAddonConfig,
    track: &SourceCandidateTrack,
) -> Result<ResolvedSourceStream> {
    resolve_addon_stream_with_options(
        http,
        None,
        config,
        track,
        StreamQualityTier::Lossless,
        true,
    )
    .await
}

pub async fn resolve_addon_stream_with_options(
    http: &reqwest::Client,
    cache: Option<&AddonRuntimeCache>,
    config: &StoredAddonConfig,
    track: &SourceCandidateTrack,
    tier: StreamQualityTier,
    stereo_only: bool,
) -> Result<ResolvedSourceStream> {
    let mut endpoint = Url::parse(&format!("{}/stream/", config.base_url.trim_end_matches('/')))?;
    endpoint
        .path_segments_mut()
        .map_err(|_| anyhow!("Invalid addon base URL"))?
        .pop_if_empty()
        .push(&track.id);
    apply_addon_query_params(&mut endpoint, config, tier, stereo_only);

    let cache_key = format!("{}|{}", config.id, endpoint.as_str());
    if let Some(hit) = cache.and_then(|c| c.get_stream(&cache_key)) {
        return Ok(hit);
    }

    let resp = match send_addon_request(
        http,
        cache,
        &config.base_url,
        endpoint.clone(),
        STREAM_TIMEOUT_SECS,
    )
    .await
    {
        Ok(resp) => resp,
        Err(err) => {
            if let Some(row_stream) = fallback_stream_from_row(config, track) {
                return Ok(row_stream);
            }
            return Err(err);
        }
    };

    if resp.status() == StatusCode::NOT_FOUND {
        if let Some(row_stream) = fallback_stream_from_row(config, track) {
            return Ok(row_stream);
        }
        return Err(anyhow!("Addon stream not found (HTTP 404)"));
    }
    if !resp.status().is_success() {
        return Err(anyhow!("Addon stream HTTP {}", resp.status().as_u16()));
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.starts_with("audio/") || content_type == "application/octet-stream" {
        let final_url = resp.url().to_string();
        if is_malformed_stream_url(&final_url) {
            return Err(anyhow!("Addon returned a malformed audio URL"));
        }
        let resolved = ResolvedSourceStream {
            source_id: config.id.clone(),
            source_name: config.name.clone(),
            track_id: track.id.clone(),
            url: final_url,
            headers: HashMap::new(),
            mime_type: Some(content_type),
            format: track.format.clone(),
            codec: track.codec.clone(),
            bitrate_kbps: track.bitrate_kbps,
            sample_rate_hz: track.sample_rate_hz,
            bit_depth: track.bit_depth,
            lossless: track.lossless || addon_has_lossless_capability(config),
            transport: None,
            hi_res: track.hi_res,
            dolby_atmos: track.dolby_atmos,
            quality_label: track.quality_label.clone(),
        };
        if let Some(c) = cache {
            c.put_stream(cache_key, resolved.clone());
        }
        return Ok(resolved);
    }

    let body = read_bounded_text(resp, MAX_RESPONSE_BYTES).await?;
    let payload: RawStreamPayload = serde_json::from_str(&body)
        .map_err(|err| anyhow!("Invalid addon stream payload: {err}"))?;

    if is_encrypted_value(payload.encrypted.as_ref()) {
        return Err(anyhow!("Addon returned an encrypted DRM stream"));
    }

    let stream_url = payload
        .url
        .or(payload.stream_url)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let Some(stream_url) = stream_url else {
        if let Some(row_stream) = fallback_stream_from_row(config, track) {
            return Ok(row_stream);
        }
        let detail = payload
            .error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Addon returned no playable stream URL");
        return Err(anyhow!("{detail}"));
    };

    if is_malformed_stream_url(&stream_url) {
        return Err(anyhow!("Addon returned a malformed stream URL"));
    }

    let quality_text = [
        payload.quality.as_deref().unwrap_or(""),
        payload.stream_quality.as_deref().unwrap_or(""),
        payload.audio_quality.as_deref().unwrap_or(""),
        payload.format.as_deref().unwrap_or(""),
    ]
    .join(" ");

    let stated_codec = payload
        .codec
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| payload.file_codec.as_deref().filter(|s| !s.trim().is_empty()))
        .or(track.codec.as_deref());
    let stated_container = payload
        .container
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            payload
                .container_format
                .as_deref()
                .filter(|s| !s.trim().is_empty())
        });

    let atmos_text = format!(
        "{} {} {} {} {}",
        quality_text,
        payload.audio_mode.as_deref().unwrap_or(""),
        payload.audio_modes.join(" "),
        stated_codec.unwrap_or(""),
        payload.mime_type.as_deref().unwrap_or(""),
    );
    let dolby_atmos = payload.atmos.unwrap_or(false) || atmos_regex().is_match(&atmos_text);

    let transport = normalize_transport(
        payload.manifest.as_deref(),
        payload.media_type.as_deref(),
        payload.format.as_deref(),
        &stream_url,
    );

    let codec = infer_codec(
        stated_codec,
        stated_container,
        payload.mime_type.as_deref(),
        &quality_text,
        dolby_atmos,
        &stream_url,
    )
    .or_else(|| track.codec.clone());

    let format = payload.format.or_else(|| track.format.clone());
    let sample_rate_hz = normalize_sample_rate_hz(
        json_f64(payload.sample_rate_hz.as_ref()),
        &quality_text,
    )
    .or(track.sample_rate_hz);
    let bit_depth =
        normalize_bit_depth(json_f64(payload.bit_depth.as_ref()), &quality_text).or(track.bit_depth);

    let tier_fallback_kbps = match tier {
        StreamQualityTier::High => Some(320),
        StreamQualityTier::Low => Some(128),
        StreamQualityTier::Lossless => None,
    };
    let bitrate_kbps = normalize_bitrate_kbps(json_f64(payload.bitrate_kbps.as_ref()), &quality_text)
        .or(track.bitrate_kbps)
        .or(tier_fallback_kbps);

    let codec_is_lossless = codec
        .as_deref()
        .is_some_and(|c| matches!(c, "flac" | "alac" | "wav" | "aiff"));
    let codec_is_lossy = codec
        .as_deref()
        .is_some_and(|c| matches!(c, "mp3" | "aac" | "he-aac" | "opus" | "ogg" | "eac3-joc" | "ec-3"));

    let lossless = if dolby_atmos || codec_is_lossy {
        false
    } else if let Some(explicit) = payload.lossless {
        explicit
    } else if codec_is_lossless {
        true
    } else {
        quality_text_implies_lossless(&quality_text)
            || payload
                .mime_type
                .as_deref()
                .is_some_and(|m| m.to_ascii_lowercase().contains("flac"))
            || track.lossless
    };

    let hi_res = !dolby_atmos
        && (hires_regex().is_match(&quality_text)
            || bit_depth.is_some_and(|b| b >= 24)
            || sample_rate_hz.is_some_and(|sr| sr > 48_000)
            || track.hi_res);

    let quality_label = payload
        .quality
        .or(payload.stream_quality)
        .or(payload.audio_quality)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| track.quality_label.clone());

    let mime_type = payload.mime_type.or_else(|| {
        match transport.as_deref() {
            Some("dash") => Some("application/dash+xml".to_string()),
            Some("hls") => Some("application/vnd.apple.mpegurl".to_string()),
            _ => track.mime_type.clone(),
        }
    });

    let resolved = ResolvedSourceStream {
        source_id: config.id.clone(),
        source_name: config.name.clone(),
        track_id: track.id.clone(),
        url: stream_url,
        headers: payload.headers,
        mime_type,
        format,
        codec,
        bitrate_kbps,
        sample_rate_hz,
        bit_depth,
        lossless,
        transport,
        hi_res,
        dolby_atmos,
        quality_label,
    };

    if let Some(c) = cache {
        c.put_stream(cache_key, resolved.clone());
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::{Path, Query};
    use axum::http::header;
    use axum::response::IntoResponse;
    use axum::routing::get;
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::net::TcpListener;

    #[test]
    fn normalizes_manifest_or_root_url() {
        assert_eq!(
            normalize_base_url("my-addon.example.com/manifest.json").unwrap(),
            "https://my-addon.example.com"
        );
        assert_eq!(
            normalize_base_url("http://127.0.0.1:8080/sub/manifest.json/").unwrap(),
            "http://127.0.0.1:8080/sub"
        );
    }

    #[test]
    fn rejects_malformed_and_doubled_origin_urls() {
        assert!(is_malformed_stream_url(""));
        assert!(is_malformed_stream_url("/relative/track.flac"));
        assert!(is_malformed_stream_url(
            "https://sp-ad-fa.audio.tidal.com/mediatracks/abc/https://sp-ad-fa.audio.tidal.com/mediatracks/abc/0.mp4"
        ));
        assert!(!is_malformed_stream_url(
            "https://cdn.example.com/get?url=https://real.example.com/f.flac"
        ));
    }

    #[tokio::test]
    async fn identifies_searches_and_resolves_mock_addon() {
        let app = Router::new()
            .route(
                "/manifest.json",
                get(|| async {
                    Json(serde_json::json!({
                        "id": "hi-res-test",
                        "name": "Hi-Res Addon",
                        "version": "1.0.0",
                        "resources": ["search", "stream"],
                        "checkValidLossless": true,
                        "searchMetadata": true,
                        "settings": [
                            {
                                "key": "quality",
                                "default": "lossless",
                                "options": [
                                    { "value": "lossless", "label": "Lossless FLAC" },
                                    { "value": "high", "label": "High 320kbps" }
                                ]
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/search",
                get(|Query(params): Query<HashMap<String, String>>| async move {
                    let q = params.get("q").cloned().unwrap_or_default();
                    let has_meta = params.contains_key("title") && params.contains_key("artist");
                    Json(serde_json::json!({
                        "results": [
                            {
                                "id": "trk-42",
                                "title": format!("Test {q}"),
                                "artist": if has_meta { "Metadata Artist" } else { "Tester" },
                                "album": "Demo",
                                "durationSec": 200,
                                "codec": "FLAC",
                                "lossless": true
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/stream/{id}",
                get(|Path(id): Path<String>| async move {
                    Json(serde_json::json!({
                        "url": format!("https://cdn.example.com/audio/{id}.flac"),
                        "codec": "FLAC",
                        "sampleRateHz": 96000,
                        "bitDepth": 24,
                        "lossless": true
                    }))
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let http = reqwest::Client::new();
        let probe = identify_and_probe(
            &http,
            &format!("http://127.0.0.1:{}/manifest.json", addr.port()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(probe.config.name, "Hi-Res Addon");
        assert!(probe.config.check_valid_lossless);
        assert!(probe.config.search_metadata);
        assert_eq!(probe.config.quality_options.len(), 2);
        assert!(matches!(probe.health, AddonHealthStatus::Ok { .. }));

        let hits = search_addon(&http, &probe.config, "song", Some("Song"), Some("Artist"))
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].artist, "Metadata Artist");

        let stream = resolve_addon_stream(&http, &probe.config, &hits[0])
            .await
            .unwrap();
        assert_eq!(stream.url, "https://cdn.example.com/audio/trk-42.flac");
        assert_eq!(stream.sample_rate_hz, Some(96000));
        assert!(stream.lossless);
        assert!(stream.hi_res);
    }

    #[tokio::test]
    async fn q_only_addon_omits_title_and_artist_hints_and_keeps_check_valid_lossless_false() {
        let app = Router::new()
            .route(
                "/manifest.json",
                get(|| async {
                    Json(serde_json::json!({
                        "id": "q-only-flac",
                        "name": "FLAC Q-Only",
                        "version": "1.0.0",
                        "resources": ["search"]
                    }))
                }),
            )
            .route(
                "/search",
                get(|Query(params): Query<HashMap<String, String>>| async move {
                    assert!(!params.contains_key("title"));
                    assert!(!params.contains_key("artist"));
                    Json(serde_json::json!({
                        "tracks": [
                            {
                                "id": "row-1",
                                "title": "Nocturne",
                                "artist": "Chopin",
                                "albumArtworkURL": "https://cdn.example.com/art.jpg",
                                "format": "flac",
                                "streamURL": "https://cdn.example.com/nocturne.flac"
                            }
                        ]
                    }))
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let http = reqwest::Client::new();
        let probe = identify_and_probe(&http, &format!("http://127.0.0.1:{}", addr.port()), None)
            .await
            .unwrap();
        assert!(!probe.config.check_valid_lossless);
        assert!(!probe.config.search_metadata);

        let hits = search_addon(&http, &probe.config, "nocturne", Some("Nocturne"), Some("Chopin"))
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(
            hits[0].artwork_url.as_deref(),
            Some("https://cdn.example.com/art.jpg")
        );
        // /stream/row-1 returns 404 so resolver must fall back to the search row's streamURL.
        let stream = resolve_addon_stream(&http, &probe.config, &hits[0])
            .await
            .unwrap();
        assert_eq!(stream.url, "https://cdn.example.com/nocturne.flac");
        assert!(stream.lossless);
    }

    #[tokio::test]
    async fn parses_tidal_extensionless_dash_hires_text_and_rejects_encrypted() {
        let app = Router::new()
            .route(
                "/manifest.json",
                get(|| async {
                    Json(serde_json::json!({
                        "id": "unified-hires",
                        "name": "Unified Hi-Res",
                        "resources": ["search", "stream"],
                        "settings": [
                            {
                                "key": "quality",
                                "default": "max",
                                "options": [
                                    { "value": "max", "label": "Hi-Res FLAC" },
                                    { "value": "high", "label": "High 320" },
                                    { "value": "low", "label": "Low 128" }
                                ]
                            },
                            { "key": "atmos", "default": "auto" }
                        ]
                    }))
                }),
            )
            .route(
                "/search",
                get(|| async {
                    Json(serde_json::json!({
                        "tracks": [
                            {
                                "id": "tidal:123",
                                "title": "Midnight City",
                                "artist": "M83",
                                "duration": 243.0,
                                "audioQuality": "HI_RES_LOSSLESS"
                            },
                            {
                                "id": "drm:999",
                                "title": "Protected",
                                "artist": "Label"
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/stream/{id}",
                get(
                    |Path(id): Path<String>, Query(params): Query<HashMap<String, String>>| async move {
                        if id == "drm:999" {
                            return Json(serde_json::json!({
                                "url": "https://cdn.example.com/drm.mpd",
                                "encrypted": "widevine"
                            }));
                        }
                        assert_eq!(params.get("atmos").map(String::as_str), Some("0"));
                        Json(serde_json::json!({
                            "url": "https://im-fa.manifest.tidal.com/1/manifests/opaque-token",
                            "format": "dash",
                            "quality": "Tidal · Hi-Res FLAC 24-bit / 96 kHz (DASH)",
                            "streamQuality": "[Tidal] HI_RES_LOSSLESS",
                            "bitrate": 3200000
                        }))
                    },
                ),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let http = reqwest::Client::new();
        let probe = identify_and_probe(&http, &format!("http://127.0.0.1:{}", addr.port()), None)
            .await
            .unwrap();
        let hits = search_addon(&http, &probe.config, "midnight", None, None)
            .await
            .unwrap();
        assert!(hits[0].hi_res);
        assert!(hits[0].lossless);

        let dash_stream = resolve_addon_stream(&http, &probe.config, &hits[0])
            .await
            .unwrap();
        assert_eq!(dash_stream.transport.as_deref(), Some("dash"));
        assert_eq!(dash_stream.mime_type.as_deref(), Some("application/dash+xml"));
        assert_eq!(dash_stream.codec.as_deref(), Some("flac"));
        assert_eq!(dash_stream.sample_rate_hz, Some(96_000));
        assert_eq!(dash_stream.bit_depth, Some(24));
        assert_eq!(dash_stream.bitrate_kbps, Some(3200));
        assert!(dash_stream.lossless);
        assert!(dash_stream.hi_res);

        let drm_err = resolve_addon_stream(&http, &probe.config, &hits[1]).await;
        assert!(drm_err.is_err());
    }

    #[tokio::test]
    async fn retries_429_and_caches_search_results() {
        let hits_count = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&hits_count);

        let app = Router::new()
            .route(
                "/manifest.json",
                get(|| async {
                    Json(serde_json::json!({
                        "id": "rate-limited",
                        "name": "Rate Limited FLAC",
                        "resources": ["search", "stream"]
                    }))
                }),
            )
            .route(
                "/search",
                get(move || {
                    let counter = Arc::clone(&counter);
                    async move {
                        let n = counter.fetch_add(1, Ordering::SeqCst);
                        if n == 0 {
                            return (
                                StatusCode::TOO_MANY_REQUESTS,
                                [(header::RETRY_AFTER, "0.5")],
                                "slow down",
                            )
                                .into_response();
                        }
                        Json(serde_json::json!({
                            "tracks": [
                                { "id": "ok-1", "title": "Cached Song", "artist": "Artist", "format": "flac" }
                            ]
                        }))
                        .into_response()
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let http = reqwest::Client::new();
        let cache = AddonRuntimeCache::new();
        let cfg = StoredAddonConfig {
            id: "addon:rl".to_string(),
            name: "Rate Limited FLAC".to_string(),
            base_url: format!("http://127.0.0.1:{}", addr.port()),
            enabled: true,
            ..Default::default()
        };

        let first = search_addon_with_options(
            &http,
            Some(&cache),
            &cfg,
            "cached",
            None,
            None,
            StreamQualityTier::Lossless,
        )
        .await
        .unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(hits_count.load(Ordering::SeqCst), 2);

        let second = search_addon_with_options(
            &http,
            Some(&cache),
            &cfg,
            "cached",
            None,
            None,
            StreamQualityTier::Lossless,
        )
        .await
        .unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(hits_count.load(Ordering::SeqCst), 2);
    }
}
