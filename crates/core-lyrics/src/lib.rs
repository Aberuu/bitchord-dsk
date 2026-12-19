use anyhow::{anyhow, Result};
use core_auth::youtube::{decode_request_body, serialize_response, HttpResponsePayload};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::Deserialize;
use std::collections::HashMap;
use url::Url;

const LYRIC_HOSTS: &[&str] = &[
    "mobileservice.kugou.com",
    "lyrics.kugou.com",
    "apic.musixmatch.com",
    "www.musixmatch.com",
    "genius.com",
    "music.apple.com",
    "amp-api.music.apple.com",
    "api.paxsenix.org",
    "lyrics.paxsenix.org",
    "lyrics-api.boidu.dev",
    "unison.boidu.dev",
    "lrc.red",
    "lyrics-api.binimum.org",
    "lrclib.net",
    "lyricsplus.prjktla.my.id",
    "lyricsplus.binimum.org",
    "translate.googleapis.com",
    "www.ultimate-guitar.com",
    "tabs.ultimate-guitar.com",
];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequestParams {
    pub url: String,
    pub method: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
    pub body_encoding: Option<String>,
}

pub struct LyricsProxy {
    http: reqwest::Client,
}

impl LyricsProxy {
    pub fn new(http: reqwest::Client) -> Self {
        Self { http }
    }

    pub async fn fetch_lyrics(&self, params: HttpRequestParams) -> Result<HttpResponsePayload> {
        let parsed = Url::parse(&params.url)?;
        if !is_allowed_lyric_host(&parsed) {
            return Err(anyhow!(
                "forbidden: lyrics.fetch does not serve {}",
                parsed.origin().ascii_serialization()
            ));
        }

        let host = parsed.host_str().unwrap_or("");
        let mut headers = build_headers(params.headers.as_ref());
        apply_host_headers(host, &mut headers);

        self.send(params, headers).await
    }

    pub async fn fetch_addon(&self, params: HttpRequestParams) -> Result<HttpResponsePayload> {
        let parsed = Url::parse(&params.url)?;
        if parsed.scheme() != "https" && parsed.scheme() != "http" {
            return Err(anyhow!("forbidden: addon.fetch requires http or https"));
        }
        let headers = build_headers(params.headers.as_ref());
        self.send(params, headers).await
    }

    async fn send(
        &self,
        params: HttpRequestParams,
        headers: HeaderMap,
    ) -> Result<HttpResponsePayload> {
        let method = reqwest::Method::from_bytes(
            params.method.as_deref().unwrap_or("GET").as_bytes(),
        )?;
        let mut req = self.http.request(method, &params.url).headers(headers);
        if let Some(body) =
            decode_request_body(params.body.as_deref(), params.body_encoding.as_deref())?
        {
            req = req.body(body);
        }
        let resp = req.send().await?;
        serialize_response(resp).await
    }
}

fn is_allowed_lyric_host(parsed: &Url) -> bool {
    let host = parsed.host_str().unwrap_or("");
    parsed.scheme() == "https" && LYRIC_HOSTS.contains(&host)
}

fn apply_host_headers(host: &str, headers: &mut HeaderMap) {
    // Match session headers required by Apple Music, Musixmatch, and Ultimate Guitar.
    if host == "amp-api.music.apple.com" || host == "music.apple.com" {
        headers.insert("origin", HeaderValue::from_static("https://music.apple.com"));
        headers.insert("referer", HeaderValue::from_static("https://music.apple.com/"));
    } else if host == "apic.musixmatch.com" || host == "www.musixmatch.com" {
        if !headers.contains_key("cookie") {
            headers.insert("cookie", HeaderValue::from_static("mxm_bab=AB"));
        }
    } else if host == "www.ultimate-guitar.com" || host == "tabs.ultimate-guitar.com" {
        if !headers.contains_key("accept") {
            headers.insert(
                "accept",
                HeaderValue::from_static(
                    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                ),
            );
        }
        if !headers.contains_key("accept-language") {
            headers.insert("accept-language", HeaderValue::from_static("en-US,en;q=0.9"));
        }
        if host == "tabs.ultimate-guitar.com" && !headers.contains_key("referer") {
            headers.insert(
                "referer",
                HeaderValue::from_static("https://www.ultimate-guitar.com/"),
            );
        }
    }
}

fn build_headers(raw: Option<&HashMap<String, String>>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    if let Some(map) = raw {
        for (k, v) in map {
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(v),
            ) {
                headers.insert(name, val);
            }
        }
    }
    headers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_ultimate_guitar_https_and_rejects_unlisted_or_http() {
        let search = Url::parse("https://www.ultimate-guitar.com/search.php?value=tarot").unwrap();
        let tab = Url::parse("https://tabs.ultimate-guitar.com/tab/-feast/tarot-chords-5463714").unwrap();
        let http_tab = Url::parse("http://tabs.ultimate-guitar.com/tab/-feast/tarot-chords-5463714").unwrap();
        let chordtela = Url::parse("https://www.chordtela.com/?s=tarot").unwrap();

        assert!(is_allowed_lyric_host(&search));
        assert!(is_allowed_lyric_host(&tab));
        assert!(!is_allowed_lyric_host(&http_tab));
        assert!(!is_allowed_lyric_host(&chordtela));
    }

    #[test]
    fn sets_ug_headers_without_overwriting_caller_values() {
        let mut tab_headers = HeaderMap::new();
        apply_host_headers("tabs.ultimate-guitar.com", &mut tab_headers);
        assert_eq!(
            tab_headers.get("accept").and_then(|v| v.to_str().ok()),
            Some("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        );
        assert_eq!(
            tab_headers.get("accept-language").and_then(|v| v.to_str().ok()),
            Some("en-US,en;q=0.9")
        );
        assert_eq!(
            tab_headers.get("referer").and_then(|v| v.to_str().ok()),
            Some("https://www.ultimate-guitar.com/")
        );

        let mut search_headers = HeaderMap::new();
        search_headers.insert("accept", HeaderValue::from_static("text/html"));
        apply_host_headers("www.ultimate-guitar.com", &mut search_headers);
        assert_eq!(
            search_headers.get("accept").and_then(|v| v.to_str().ok()),
            Some("text/html")
        );
        assert!(search_headers.get("referer").is_none());
    }
}
