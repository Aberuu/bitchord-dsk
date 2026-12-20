use anyhow::{anyhow, Context, Result};
use regex::Regex;
use std::collections::HashMap;
use std::sync::OnceLock;
use url::Url;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DashPlan {
    pub initialization: String,
    pub media: Vec<String>,
}

fn content_protection_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)<ContentProtection\b").expect("valid regex"))
}

fn period_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)<Period[\s>]").expect("valid regex"))
}

fn representation_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)<Representation\b([^>]*?)(?:/>|>(.*?)</Representation>)")
            .expect("valid regex")
    })
}

fn segment_template_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)<SegmentTemplate([^>]*)>").expect("valid regex"))
}

fn segment_timeline_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)<SegmentTimeline>(.*?)</SegmentTimeline>").expect("valid regex")
    })
}

fn timeline_entry_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)<S\b([^>]*)/?>").expect("valid regex"))
}

fn presentation_duration_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)mediaPresentationDuration\s*=\s*"([^"]*)""#).expect("valid regex")
    })
}

fn iso_duration_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$")
            .expect("valid regex")
    })
}

fn xml_attr(attrs: &str, name: &str) -> Option<String> {
    let pattern = format!(r#"(?i)\b{}\s*=\s*"([^"]*)""#, regex::escape(name));
    let re = Regex::new(&pattern).ok()?;
    re.captures(attrs)
        .and_then(|c| c.get(1))
        .map(|m| unescape_xml(m.as_str()))
}

fn unescape_xml(input: &str) -> String {
    input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn parse_iso_seconds(value: &str) -> Option<f64> {
    let caps = iso_duration_re().captures(value.trim())?;
    let h = caps
        .get(1)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let m = caps
        .get(2)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let s = caps
        .get(3)
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(0.0);
    let total = h * 3600.0 + m * 60.0 + s;
    (total > 0.0).then_some(total)
}

fn is_lossless_codec(codecs: &str) -> bool {
    let lower = codecs.to_ascii_lowercase();
    lower.starts_with("flac") || lower.starts_with("alac")
}

/// Parses a single-period SegmentTemplate MPEG-DASH manifest, selecting the lossless
/// or highest-bandwidth audio representation and rejecting encrypted streams.
pub fn parse_dash_manifest(manifest: &str) -> Result<DashPlan> {
    if content_protection_re().is_match(manifest) {
        return Err(anyhow!("Encrypted DASH manifests cannot be saved offline"));
    }
    if period_re().find_iter(manifest).count() > 1 {
        return Err(anyhow!("Multi-period DASH manifests are not supported"));
    }

    let best_body = representation_re()
        .captures_iter(manifest)
        .map(|caps| {
            let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let body = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            let bandwidth = xml_attr(attrs, "bandwidth")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let codecs = xml_attr(attrs, "codecs").unwrap_or_default();
            (is_lossless_codec(&codecs), bandwidth, body)
        })
        .max_by_key(|(lossless, bw, _)| (*lossless, *bw))
        .map(|(_, _, body)| body)
        .filter(|body| segment_template_re().is_match(body));

    let scope = best_body.unwrap_or(manifest);
    let template_attrs = segment_template_re()
        .captures(scope)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
        .ok_or_else(|| anyhow!("DASH manifest has no SegmentTemplate"))?;

    let initialization = xml_attr(template_attrs, "initialization")
        .ok_or_else(|| anyhow!("DASH manifest has no initialization segment"))?;
    let media_template = xml_attr(template_attrs, "media")
        .ok_or_else(|| anyhow!("DASH manifest has no media template"))?;
    if !media_template.contains("$Number$") {
        return Err(anyhow!("Unsupported DASH media template (expected $Number$)"));
    }

    let timescale = xml_attr(template_attrs, "timescale")
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| *v > 0.0)
        .unwrap_or(1.0);
    let start_number = xml_attr(template_attrs, "startNumber")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(1);

    let mut segment_count: usize = 0;
    if let Some(timeline) = segment_timeline_re()
        .captures(scope)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
    {
        for entry in timeline_entry_re().captures_iter(timeline) {
            let attrs = entry.get(1).map(|m| m.as_str()).unwrap_or("");
            let Some(_d) = xml_attr(attrs, "d").and_then(|v| v.parse::<u64>().ok()) else {
                continue;
            };
            let repeat = xml_attr(attrs, "r")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0);
            segment_count = segment_count.saturating_add(repeat.saturating_add(1));
        }
    }

    if segment_count == 0 {
        let seg_dur = xml_attr(template_attrs, "duration")
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| *v > 0.0)
            .ok_or_else(|| anyhow!("DASH manifest has neither SegmentTimeline nor duration"))?;
        let total_sec = presentation_duration_re()
            .captures(manifest)
            .and_then(|c| c.get(1))
            .and_then(|m| parse_iso_seconds(m.as_str()))
            .ok_or_else(|| anyhow!("DASH manifest states no mediaPresentationDuration"))?;
        segment_count = ((total_sec / (seg_dur / timescale)).ceil() as usize).max(1);
    }

    let media = (0..segment_count)
        .map(|i| media_template.replace("$Number$", &(start_number + i as u64).to_string()))
        .collect::<Vec<_>>();

    if media.is_empty() {
        return Err(anyhow!("DASH manifest has no media segments"));
    }

    Ok(DashPlan {
        initialization,
        media,
    })
}

async fn fetch_bytes(
    http: &reqwest::Client,
    url: &str,
    headers: &HashMap<String, String>,
) -> Result<Vec<u8>> {
    let mut req = http.get(url);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let resp = req.send().await.with_context(|| format!("GET {url}"))?;
    if !resp.status().is_success() {
        return Err(anyhow!("Segment HTTP {}", resp.status().as_u16()));
    }
    Ok(resp.bytes().await?.to_vec())
}

pub async fn download_dash_bytes<F>(
    http: &reqwest::Client,
    manifest_url: &str,
    headers: &HashMap<String, String>,
    on_fraction: F,
) -> Result<Vec<u8>>
where
    F: Fn(f32),
{
    let base = Url::parse(manifest_url)?;
    let raw = fetch_bytes(http, manifest_url, headers).await?;
    let xml = String::from_utf8(raw).map_err(|_| anyhow!("DASH manifest is not valid UTF-8"))?;
    let plan = parse_dash_manifest(&xml)?;

    let total = (plan.media.len() + 1) as f32;
    let mut out = Vec::new();

    let init_url = base
        .join(&plan.initialization)
        .map_err(|_| anyhow!("Invalid DASH init segment URL"))?;
    let init_bytes = fetch_bytes(http, init_url.as_str(), headers).await?;
    out.extend_from_slice(&init_bytes);
    on_fraction((1.0 / total).clamp(0.0, 0.95));

    for (idx, seg_ref) in plan.media.iter().enumerate() {
        let seg_url = base
            .join(seg_ref)
            .map_err(|_| anyhow!("Invalid DASH media segment URL"))?;
        let seg_bytes = fetch_bytes(http, seg_url.as_str(), headers).await?;
        out.extend_from_slice(&seg_bytes);
        on_fraction((((idx + 2) as f32) / total).clamp(0.0, 0.95));
    }

    Ok(out)
}

fn hls_attr_uri(line: &str) -> Option<String> {
    let re = Regex::new(r#"(?i)URI="([^"]+)""#).ok()?;
    re.captures(line)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

fn hls_attr_bandwidth(line: &str) -> u64 {
    let Ok(re) = Regex::new(r"(?i)BANDWIDTH=(\d+)") else {
        return 0;
    };
    re.captures(line)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u64>().ok())
        .unwrap_or(0)
}

fn select_hls_variant(playlist: &str) -> Option<String> {
    let mut best: Option<(u64, String)> = None;
    let mut pending_bw: Option<u64> = None;
    for raw_line in playlist.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-STREAM-INF:") {
            pending_bw = Some(hls_attr_bandwidth(line));
            continue;
        }
        if !line.starts_with('#') {
            if let Some(bw) = pending_bw.take() {
                if best.as_ref().is_none_or(|(best_bw, _)| bw > *best_bw) {
                    best = Some((bw, line.to_string()));
                }
            }
        }
    }
    best.map(|(_, uri)| uri)
}

pub async fn download_hls_bytes<F>(
    http: &reqwest::Client,
    playlist_url: &str,
    headers: &HashMap<String, String>,
    on_fraction: F,
) -> Result<Vec<u8>>
where
    F: Fn(f32),
{
    let mut current_base = Url::parse(playlist_url)?;
    let raw = fetch_bytes(http, playlist_url, headers).await?;
    let mut text =
        String::from_utf8(raw).map_err(|_| anyhow!("HLS playlist is not valid UTF-8"))?;

    if let Some(variant) = select_hls_variant(&text) {
        let variant_url = current_base
            .join(&variant)
            .map_err(|_| anyhow!("Invalid HLS variant URL"))?;
        let variant_bytes = fetch_bytes(http, variant_url.as_str(), headers).await?;
        text = String::from_utf8(variant_bytes)
            .map_err(|_| anyhow!("HLS variant playlist is not valid UTF-8"))?;
        current_base = variant_url;
    }

    let mut init_ref: Option<String> = None;
    let mut media_refs: Vec<String> = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-KEY:") && !line.to_ascii_uppercase().contains("METHOD=NONE") {
            return Err(anyhow!("Encrypted HLS streams cannot be saved offline"));
        }
        if line.starts_with("#EXT-X-MAP:") {
            if init_ref.is_none() {
                init_ref = hls_attr_uri(line);
            }
            continue;
        }
        if !line.starts_with('#') {
            media_refs.push(line.to_string());
        }
    }

    if media_refs.is_empty() {
        return Err(anyhow!("HLS playlist contained no media segments"));
    }

    let total = (media_refs.len() + usize::from(init_ref.is_some())) as f32;
    let mut out = Vec::new();
    let mut done: usize = 0;

    if let Some(init) = init_ref {
        let url = current_base
            .join(&init)
            .map_err(|_| anyhow!("Invalid HLS map URI"))?;
        out.extend_from_slice(&fetch_bytes(http, url.as_str(), headers).await?);
        done += 1;
        on_fraction((done as f32 / total).clamp(0.0, 0.95));
    }

    for seg in media_refs {
        let url = current_base
            .join(&seg)
            .map_err(|_| anyhow!("Invalid HLS segment URI"))?;
        out.extend_from_slice(&fetch_bytes(http, url.as_str(), headers).await?);
        done += 1;
        on_fraction((done as f32 / total).clamp(0.0, 0.95));
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dash_parser_prefers_flac_representation_and_expands_repeat() {
        let xml = r#"
        <MPD mediaPresentationDuration="PT30S">
          <Period>
            <AdaptationSet mimeType="audio/mp4">
              <Representation id="aac" bandwidth="128000" codecs="mp4a.40.2">
                <SegmentTemplate initialization="aac/init.mp4" media="aac/$Number$.m4s" timescale="1000" startNumber="1">
                  <SegmentTimeline><S d="4000" r="1"/></SegmentTimeline>
                </SegmentTemplate>
              </Representation>
              <Representation id="flac" bandwidth="1411000" codecs="flac">
                <SegmentTemplate initialization="flac/init.mp4" media="flac/$Number$.m4s?tok=a&amp;b=1" timescale="44100" startNumber="1">
                  <SegmentTimeline><S d="176400" r="2"/></SegmentTimeline>
                </SegmentTemplate>
              </Representation>
            </AdaptationSet>
          </Period>
        </MPD>"#;

        let plan = parse_dash_manifest(xml).unwrap();
        assert_eq!(plan.initialization, "flac/init.mp4");
        assert_eq!(
            plan.media,
            vec![
                "flac/1.m4s?tok=a&b=1",
                "flac/2.m4s?tok=a&b=1",
                "flac/3.m4s?tok=a&b=1",
            ]
        );
    }

    #[test]
    fn dash_parser_rejects_encrypted_manifest() {
        let xml = r#"<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="urn:uuid:edef8ba9"/></AdaptationSet></Period></MPD>"#;
        assert!(parse_dash_manifest(xml).is_err());
    }
}
