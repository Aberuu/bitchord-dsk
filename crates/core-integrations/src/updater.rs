use anyhow::{anyhow, Context, Result};
use core_auth::DesktopPrefs;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const MAX_MAJOR_PATCH_LAG: u32 = 3;
pub const DEFAULT_GITHUB_RELEASES_URL: &str =
    "https://api.github.com/repos/Aberuu/bitchord-dsk/releases?per_page=30";
pub const DEFAULT_RELEASE_PAGE_URL: &str = "https://github.com/Aberuu/bitchord-dsk/releases";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
    pub prerelease: Option<String>,
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (&self.prerelease, &other.prerelease) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => compare_prerelease(a, b),
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn compare_prerelease(a: &str, b: &str) -> Ordering {
    let mut parts_a = a.split('.');
    let mut parts_b = b.split('.');
    loop {
        match (parts_a.next(), parts_b.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(pa), Some(pb)) => {
                let ord = match (pa.parse::<u64>(), pb.parse::<u64>()) {
                    (Ok(na), Ok(nb)) => na.cmp(&nb),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => pa.cmp(pb),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

pub fn parse_semver(raw: &str) -> Option<SemVer> {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    if cleaned.is_empty() {
        return None;
    }
    let without_build = cleaned.split('+').next().unwrap_or(cleaned);
    let (core, prerelease) = match without_build.split_once('-') {
        Some((c, pre)) if !pre.trim().is_empty() => (c, Some(pre.trim().to_string())),
        Some((c, _)) => (c, None),
        None => (without_build, None),
    };
    let mut nums = core.split('.');
    let major = nums.next()?.parse::<u32>().ok()?;
    let minor = nums.next()?.parse::<u32>().ok()?;
    let patch = match nums.next() {
        Some(p) => p.parse::<u32>().ok()?,
        None => 0,
    };
    if nums.next().is_some() {
        return None;
    }
    Some(SemVer {
        major,
        minor,
        patch,
        prerelease,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub status: String,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub major_patch_lag: u32,
    pub max_major_patch_lag: u32,
    pub mandatory: bool,
    pub release_url: Option<String>,
    pub installer_url: Option<String>,
    pub installer_sha256: Option<String>,
    pub installer_file_name: Option<String>,
    pub downloaded_path: Option<String>,
    pub notes: Option<String>,
    #[serde(default = "default_update_kind")]
    pub update_kind: String,
    #[serde(default)]
    pub web_bundle_url: Option<String>,
    #[serde(default)]
    pub web_bundle_sha256: Option<String>,
    #[serde(default)]
    pub web_bundle_size: Option<u64>,
    #[serde(default)]
    pub native_version: Option<String>,
    #[serde(default = "default_requires_restart")]
    pub requires_restart: bool,
}

fn default_update_kind() -> String {
    "full".to_string()
}

fn default_requires_restart() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManifest {
    pub version: String,
    #[serde(default)]
    pub native_version: Option<String>,
    pub native_hash: String,
    #[serde(default)]
    pub web_bundle_file_name: Option<String>,
    #[serde(default)]
    pub web_bundle_sha256: Option<String>,
    #[serde(default)]
    pub web_bundle_size: Option<u64>,
    #[serde(default)]
    pub installer_file_name: Option<String>,
    #[serde(default)]
    pub installer_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingInstall {
    path: String,
}

impl UpdateCheckResult {
    fn fallback_fields_full(&mut self) {
        self.update_kind = "full".to_string();
        self.requires_restart = true;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterPrefsPayload {
    pub auto_check_updates: bool,
    pub auto_download_updates: bool,
    pub update_feed_url: Option<String>,
    pub skipped_version: Option<String>,
}

impl From<&DesktopPrefs> for UpdaterPrefsPayload {
    fn from(prefs: &DesktopPrefs) -> Self {
        Self {
            auto_check_updates: prefs.auto_check_updates,
            auto_download_updates: prefs.auto_download_updates,
            update_feed_url: prefs.update_feed_url.clone(),
            skipped_version: prefs.skipped_version.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub received_bytes: u64,
    pub total_bytes: Option<u64>,
    pub phase: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseAssetItem {
    pub name: String,
    pub download_url: String,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseItem {
    pub tag_name: String,
    pub draft: bool,
    pub prerelease: bool,
    pub html_url: Option<String>,
    pub body: Option<String>,
    pub assets: Vec<ReleaseAssetItem>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomFeedEntry {
    version: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    release_url: Option<String>,
    #[serde(default)]
    installer_url: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    file_name: Option<String>,
    #[serde(default)]
    notes: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomFeedEnvelope {
    #[serde(default)]
    releases: Vec<CustomFeedEntry>,
}

fn normalize_sha256(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    let hex_part = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed)
        .trim();
    if hex_part.len() == 64 && hex_part.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(hex_part.to_ascii_lowercase())
    } else {
        None
    }
}

fn custom_entry_to_release(entry: CustomFeedEntry) -> ReleaseItem {
    let mut assets = Vec::new();
    if let Some(url) = entry.installer_url.filter(|u| !u.trim().is_empty()) {
        let name = entry
            .file_name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| infer_filename_from_url(&url, &entry.version));
        assets.push(ReleaseAssetItem {
            name,
            download_url: url,
            sha256: normalize_sha256(entry.sha256.as_deref()),
        });
    }
    ReleaseItem {
        tag_name: entry.version,
        draft: entry.draft,
        prerelease: entry.prerelease,
        html_url: entry.release_url,
        body: entry.notes,
        assets,
    }
}

fn infer_filename_from_url(url: &str, version: &str) -> String {
    if let Ok(parsed) = url::Url::parse(url) {
        if let Some(seg) = parsed.path_segments().and_then(|mut s| s.next_back()) {
            let clean = sanitize_installer_name(seg);
            if !clean.is_empty() {
                return clean;
            }
        }
    }
    let clean_ver = version.trim_start_matches(['v', 'V']);
    format!("BitChord-{clean_ver}-setup.exe")
}

pub fn sanitize_installer_name(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let filtered: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if filtered.is_empty() || filtered == "." || filtered == ".." {
        "bitchord-update-setup.exe".to_string()
    } else {
        filtered
    }
}

pub fn parse_release_feed_json(raw: &str) -> Result<Vec<ReleaseItem>> {
    let trimmed = raw.trim();
    if trimmed.starts_with('[') {
        let gh = serde_json::from_str::<Vec<GithubRelease>>(trimmed)
            .context("Failed to parse GitHub releases JSON array")?;
        return Ok(gh
            .into_iter()
            .map(|r| ReleaseItem {
                tag_name: r.tag_name,
                draft: r.draft,
                prerelease: r.prerelease,
                html_url: r.html_url,
                body: r.body,
                assets: r
                    .assets
                    .into_iter()
                    .map(|a| ReleaseAssetItem {
                        name: a.name,
                        download_url: a.browser_download_url,
                        sha256: normalize_sha256(a.digest.as_deref()),
                    })
                    .collect(),
            })
            .collect());
    }

    if let Ok(envelope) = serde_json::from_str::<CustomFeedEnvelope>(trimmed) {
        if !envelope.releases.is_empty() {
            return Ok(envelope
                .releases
                .into_iter()
                .map(custom_entry_to_release)
                .collect());
        }
    }

    if let Ok(single_custom) = serde_json::from_str::<CustomFeedEntry>(trimmed) {
        return Ok(vec![custom_entry_to_release(single_custom)]);
    }

    if let Ok(single_gh) = serde_json::from_str::<GithubRelease>(trimmed) {
        return Ok(vec![ReleaseItem {
            tag_name: single_gh.tag_name,
            draft: single_gh.draft,
            prerelease: single_gh.prerelease,
            html_url: single_gh.html_url,
            body: single_gh.body,
            assets: single_gh
                .assets
                .into_iter()
                .map(|a| ReleaseAssetItem {
                    name: a.name,
                    download_url: a.browser_download_url,
                    sha256: normalize_sha256(a.digest.as_deref()),
                })
                .collect(),
        }]);
    }

    Err(anyhow!("Unrecognized update release feed JSON format"))
}

pub fn has_uninstaller_sibling() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let Some(dir) = exe.parent() else {
        return false;
    };
    dir.join("uninstall.exe").is_file() || dir.join("Uninstall.exe").is_file()
}

pub fn select_windows_installer(assets: &[ReleaseAssetItem]) -> Option<&ReleaseAssetItem> {
    select_windows_installer_for_mode(assets, has_uninstaller_sibling())
}

pub fn select_windows_installer_for_mode(
    assets: &[ReleaseAssetItem],
    installed_mode: bool,
) -> Option<&ReleaseAssetItem> {
    let mut ranked: Vec<(i32, &ReleaseAssetItem)> = assets
        .iter()
        .filter_map(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            if lower.ends_with(".sig") || lower.ends_with(".sha256") || lower.ends_with(".txt") {
                return None;
            }
            if lower.ends_with(".exe") {
                let is_setup = lower.contains("setup") || lower.contains("installer") || lower.contains("nsis");
                let is_x64 = lower.contains("x64") || lower.contains("win64") || lower.contains("amd64");
                let score = if installed_mode {
                    if is_setup && is_x64 {
                        100
                    } else if is_setup {
                        95
                    } else if is_x64 {
                        75
                    } else {
                        70
                    }
                } else if !is_setup && is_x64 {
                    100
                } else if !is_setup {
                    95
                } else if is_x64 {
                    85
                } else {
                    80
                };
                Some((score, asset))
            } else if lower.ends_with(".msi") {
                let is_x64 = lower.contains("x64") || lower.contains("amd64");
                let score = if installed_mode {
                    if is_x64 { 90 } else { 85 }
                } else if is_x64 {
                    75
                } else {
                    70
                };
                Some((score, asset))
            } else {
                None
            }
        })
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    ranked.first().map(|(_, asset)| *asset)
}

pub fn find_checksum_asset<'a>(
    assets: &'a [ReleaseAssetItem],
    installer_name: &str,
) -> Option<&'a ReleaseAssetItem> {
    let target_sha = format!("{}.sha256", installer_name.to_ascii_lowercase());
    assets.iter().find(|asset| {
        let lower = asset.name.to_ascii_lowercase();
        lower == target_sha || lower == "sha256sums" || lower == "sha256sums.txt"
    })
}

pub fn find_manifest_asset(assets: &[ReleaseAssetItem]) -> Option<&ReleaseAssetItem> {
    assets
        .iter()
        .find(|asset| asset.name.eq_ignore_ascii_case("update-manifest.json"))
}

pub fn parse_update_manifest(raw: &str) -> Result<UpdateManifest> {
    serde_json::from_str::<UpdateManifest>(raw).context("Failed to parse update-manifest.json")
}

pub fn parse_sha256_from_checksum_text(text: &str, installer_name: &str) -> Option<String> {
    let target_lower = installer_name.to_ascii_lowercase();
    let mut first_valid: Option<String> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash_token) = parts.next() else {
            continue;
        };
        let Some(valid_hash) = normalize_sha256(Some(hash_token)) else {
            continue;
        };
        if first_valid.is_none() {
            first_valid = Some(valid_hash.clone());
        }
        if let Some(rest) = parts.next() {
            let file_token = rest.trim_start_matches('*').to_ascii_lowercase();
            if file_token == target_lower || file_token.ends_with(&format!("/{target_lower}")) {
                return Some(valid_hash);
            }
        }
    }
    first_valid
}

pub fn updates_dir() -> PathBuf {
    core_auth::vault::app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("BitChord"))
        .join("updates")
}

pub fn compute_file_sha256(path: &Path) -> Result<String> {
    let bytes = fs::read(path).with_context(|| format!("Failed to read {}", path.display()))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Ok(hex::encode(hasher.finalize()))
}

pub fn evaluate_releases(
    current_version: &str,
    releases: &[ReleaseItem],
    downloaded_dir: Option<&Path>,
) -> UpdateCheckResult {
    evaluate_releases_with_manifest(current_version, releases, downloaded_dir, None, None)
}

pub fn evaluate_releases_with_manifest(
    current_version: &str,
    releases: &[ReleaseItem],
    downloaded_dir: Option<&Path>,
    manifest: Option<&UpdateManifest>,
    embedded_native_hash: Option<&str>,
) -> UpdateCheckResult {
    let Some(current_ver) = parse_semver(current_version) else {
        return UpdateCheckResult {
            status: "error".into(),
            current_version: current_version.to_string(),
            latest_version: None,
            major_patch_lag: 0,
            max_major_patch_lag: MAX_MAJOR_PATCH_LAG,
            mandatory: false,
            release_url: Some(DEFAULT_RELEASE_PAGE_URL.into()),
            installer_url: None,
            installer_sha256: None,
            installer_file_name: None,
            downloaded_path: None,
            notes: Some(format!("Invalid current version string: {current_version}")),
            update_kind: "full".into(),
            web_bundle_url: None,
            web_bundle_sha256: None,
            web_bundle_size: None,
            native_version: None,
            requires_restart: true,
        };
    };

    let allow_prerelease = current_ver.prerelease.is_some();
    let mut parsed: Vec<(SemVer, &ReleaseItem)> = releases
        .iter()
        .filter(|rel| !rel.draft && (allow_prerelease || !rel.prerelease))
        .filter_map(|rel| parse_semver(&rel.tag_name).map(|ver| (ver, rel)))
        .collect();

    parsed.sort_by(|a, b| a.0.cmp(&b.0));

    let Some((latest_ver, latest_rel)) = parsed.last().cloned() else {
        return UpdateCheckResult {
            status: "up_to_date".into(),
            current_version: current_version.to_string(),
            latest_version: None,
            major_patch_lag: 0,
            max_major_patch_lag: MAX_MAJOR_PATCH_LAG,
            mandatory: false,
            release_url: Some(DEFAULT_RELEASE_PAGE_URL.into()),
            installer_url: None,
            installer_sha256: None,
            installer_file_name: None,
            downloaded_path: None,
            notes: Some("No published releases found on the configured feed.".into()),
            update_kind: "full".into(),
            web_bundle_url: None,
            web_bundle_sha256: None,
            web_bundle_size: None,
            native_version: None,
            requires_restart: true,
        };
    };

    if latest_ver <= current_ver {
        return UpdateCheckResult {
            status: "up_to_date".into(),
            current_version: current_version.to_string(),
            latest_version: Some(latest_rel.tag_name.trim_start_matches(['v', 'V']).to_string()),
            major_patch_lag: 0,
            max_major_patch_lag: MAX_MAJOR_PATCH_LAG,
            mandatory: false,
            release_url: latest_rel
                .html_url
                .clone()
                .or_else(|| Some(DEFAULT_RELEASE_PAGE_URL.into())),
            installer_url: None,
            installer_sha256: None,
            installer_file_name: None,
            downloaded_path: None,
            notes: Some("BitChord Desktop is up to date.".into()),
            update_kind: "full".into(),
            web_bundle_url: None,
            web_bundle_sha256: None,
            web_bundle_size: None,
            native_version: None,
            requires_restart: true,
        };
    }

    let cur_milestone = (current_ver.major, current_ver.minor);
    let latest_milestone = (latest_ver.major, latest_ver.minor);
    let major_patch_lag = if latest_milestone <= cur_milestone {
        0
    } else if parsed.len() == 1 {
        if latest_ver.major == current_ver.major {
            latest_ver.minor.saturating_sub(current_ver.minor)
        } else {
            latest_ver
                .major
                .saturating_sub(current_ver.major)
                .saturating_add(latest_ver.minor)
        }
    } else {
        let milestones: BTreeSet<(u32, u32)> = parsed
            .iter()
            .map(|(v, _)| (v.major, v.minor))
            .filter(|m| *m > cur_milestone && *m <= latest_milestone)
            .collect();
        milestones.len() as u32
    };

    let mandatory = major_patch_lag > MAX_MAJOR_PATCH_LAG;
    let latest_clean = latest_rel.tag_name.trim_start_matches(['v', 'V']).to_string();
    let installer = select_windows_installer(&latest_rel.assets);
    let installer_file_name = installer.map(|a| sanitize_installer_name(&a.name));
    let installer_url = installer.map(|a| a.download_url.clone());
    let installer_sha256 = installer.and_then(|a| a.sha256.clone());

    let mut update_kind = "full".to_string();
    let mut requires_restart = true;
    let mut web_bundle_url = None;
    let mut web_bundle_sha256 = None;
    let mut web_bundle_size = None;
    let mut native_version = manifest.and_then(|m| m.native_version.clone());

    // Major bumps always use the full installer; web-only patches require matching native hash.
    if latest_ver.major == current_ver.major {
        if let (Some(m), Some(local_hash)) = (manifest, embedded_native_hash) {
            let manifest_ver = m.version.trim_start_matches(['v', 'V']);
            let same_hash = !local_hash.is_empty()
                && m.native_hash.eq_ignore_ascii_case(local_hash);
            if manifest_ver == latest_clean && same_hash {
                if let Some(bundle_name) = m.web_bundle_file_name.as_deref() {
                    if let Some(asset) = latest_rel
                        .assets
                        .iter()
                        .find(|a| a.name.eq_ignore_ascii_case(bundle_name))
                    {
                        update_kind = "web".to_string();
                        requires_restart = false;
                        web_bundle_url = Some(asset.download_url.clone());
                        web_bundle_sha256 = normalize_sha256(
                            m.web_bundle_sha256.as_deref().or(asset.sha256.as_deref()),
                        );
                        web_bundle_size = m.web_bundle_size;
                        native_version = m.native_version.clone();
                    }
                }
            }
        }
    }

    let downloaded_path = downloaded_dir.and_then(|dir| {
        if update_kind == "web" {
            let candidate_dir = dir.join("web-ota").join(&latest_clean);
            if candidate_dir.join("index.html").is_file() {
                return Some(candidate_dir.to_string_lossy().to_string());
            }
            return None;
        }
        let name = installer_file_name.as_deref()?;
        let candidate = dir.join(name);
        if !candidate.is_file() {
            return None;
        }
        if let Some(expected) = installer_sha256.as_deref() {
            let actual = compute_file_sha256(&candidate).ok()?;
            if actual != expected {
                return None;
            }
        }
        Some(candidate.to_string_lossy().to_string())
    });

    let status = if mandatory {
        "mandatory"
    } else if downloaded_path.is_some() {
        "downloaded"
    } else {
        "available"
    };

    UpdateCheckResult {
        status: status.into(),
        current_version: current_version.to_string(),
        latest_version: Some(latest_clean),
        major_patch_lag,
        max_major_patch_lag: MAX_MAJOR_PATCH_LAG,
        mandatory,
        release_url: latest_rel
            .html_url
            .clone()
            .or_else(|| Some(DEFAULT_RELEASE_PAGE_URL.into())),
        installer_url,
        installer_sha256,
        installer_file_name,
        downloaded_path,
        notes: latest_rel.body.clone(),
        update_kind,
        web_bundle_url,
        web_bundle_sha256,
        web_bundle_size,
        native_version,
        requires_restart,
    }
}

pub async fn fetch_releases_and_evaluate(
    http: &reqwest::Client,
    current_version: &str,
    feed_url: Option<&str>,
) -> UpdateCheckResult {
    fetch_releases_and_evaluate_with_ota(http, current_version, feed_url, None).await
}

pub async fn fetch_releases_and_evaluate_with_ota(
    http: &reqwest::Client,
    current_version: &str,
    feed_url: Option<&str>,
    embedded_native_hash: Option<&str>,
) -> UpdateCheckResult {
    let target_url = feed_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_GITHUB_RELEASES_URL);

    let resp = match http
        .get(target_url)
        .header("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(12))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return UpdateCheckResult {
                status: "error".into(),
                current_version: current_version.to_string(),
                latest_version: None,
                major_patch_lag: 0,
                max_major_patch_lag: MAX_MAJOR_PATCH_LAG,
                mandatory: false,
                release_url: Some(DEFAULT_RELEASE_PAGE_URL.into()),
                installer_url: None,
                installer_sha256: None,
                installer_file_name: None,
                downloaded_path: None,
                notes: Some(format!("Unable to reach update server: {err}")),
                update_kind: "full".into(),
                web_bundle_url: None,
                web_bundle_sha256: None,
                web_bundle_size: None,
                native_version: None,
                requires_restart: true,
            };
        }
    };

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let detail = if code == 404 {
            "No published GitHub releases yet for Aberuu/bitchord-dsk.".to_string()
        } else {
            format!("Update feed returned HTTP {code}.")
        };
        return UpdateCheckResult {
            status: if code == 404 { "up_to_date" } else { "error" }.into(),
            current_version: current_version.to_string(),
            latest_version: None,
            major_patch_lag: 0,
            max_major_patch_lag: MAX_MAJOR_PATCH_LAG,
            mandatory: false,
            release_url: Some(DEFAULT_RELEASE_PAGE_URL.into()),
            installer_url: None,
            installer_sha256: None,
            installer_file_name: None,
            downloaded_path: None,
            notes: Some(detail),
            update_kind: "full".into(),
            web_bundle_url: None,
            web_bundle_sha256: None,
            web_bundle_size: None,
            native_version: None,
            requires_restart: true,
        };
    }

    let body = match resp.text().await {
        Ok(b) => b,
        Err(err) => {
            return UpdateCheckResult {
                status: "error".into(),
                current_version: current_version.to_string(),
                latest_version: None,
                major_patch_lag: 0,
                max_major_patch_lag: MAX_MAJOR_PATCH_LAG,
                mandatory: false,
                release_url: Some(DEFAULT_RELEASE_PAGE_URL.into()),
                installer_url: None,
                installer_sha256: None,
                installer_file_name: None,
                downloaded_path: None,
                notes: Some(format!("Failed reading update feed body: {err}")),
                update_kind: "full".into(),
                web_bundle_url: None,
                web_bundle_sha256: None,
                web_bundle_size: None,
                native_version: None,
                requires_restart: true,
            };
        }
    };

    let mut releases = match parse_release_feed_json(&body) {
        Ok(list) => list,
        Err(err) => {
            return UpdateCheckResult {
                status: "error".into(),
                current_version: current_version.to_string(),
                latest_version: None,
                major_patch_lag: 0,
                max_major_patch_lag: MAX_MAJOR_PATCH_LAG,
                mandatory: false,
                release_url: Some(DEFAULT_RELEASE_PAGE_URL.into()),
                installer_url: None,
                installer_sha256: None,
                installer_file_name: None,
                downloaded_path: None,
                notes: Some(err.to_string()),
                update_kind: "full".into(),
                web_bundle_url: None,
                web_bundle_sha256: None,
                web_bundle_size: None,
                native_version: None,
                requires_restart: true,
            };
        }
    };

    // Hydrate SHA-256 from sibling .sha256 or SHA256SUMS asset when not provided inline.
    let initial = evaluate_releases(current_version, &releases, None);
    let mut manifest: Option<UpdateManifest> = None;
    if let Some(latest_tag) = initial.latest_version.as_deref() {
        if let Some(rel) = releases
            .iter_mut()
            .find(|r| r.tag_name.trim_start_matches(['v', 'V']) == latest_tag)
        {
            if initial.installer_sha256.is_none() {
                if let Some(file_name) = initial.installer_file_name.as_deref() {
                    let checksum_url = find_checksum_asset(&rel.assets, file_name)
                        .map(|a| a.download_url.clone());
                    if let Some(url) = checksum_url {
                        if let Ok(r) = http
                            .get(&url)
                            .timeout(std::time::Duration::from_secs(8))
                            .send()
                            .await
                        {
                            if r.status().is_success() {
                                if let Ok(txt) = r.text().await {
                                    if let Some(hash) =
                                        parse_sha256_from_checksum_text(&txt, file_name)
                                    {
                                        for asset in &mut rel.assets {
                                            if sanitize_installer_name(&asset.name) == file_name {
                                                asset.sha256 = Some(hash.clone());
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if embedded_native_hash.is_some() {
                if let Some(url) = find_manifest_asset(&rel.assets).map(|a| a.download_url.clone())
                {
                    if let Ok(r) = http
                        .get(&url)
                        .timeout(std::time::Duration::from_secs(8))
                        .send()
                        .await
                    {
                        if r.status().is_success() {
                            if let Ok(raw) = r.text().await {
                                manifest = parse_update_manifest(&raw).ok();
                            }
                        }
                    }
                }
            }
        }
    }

    let dir = updates_dir();
    let mut evaluated = evaluate_releases_with_manifest(
        current_version,
        &releases,
        Some(&dir),
        manifest.as_ref(),
        embedded_native_hash,
    );
    if evaluated.update_kind != "web" && evaluated.update_kind != "full" {
        evaluated.fallback_fields_full();
    }
    evaluated
}

pub async fn download_installer<F>(
    http: &reqwest::Client,
    installer_url: &str,
    file_name: Option<&str>,
    expected_sha256: Option<&str>,
    mut on_progress: F,
) -> Result<PathBuf>
where
    F: FnMut(UpdateDownloadProgress),
{
    let parsed_url = url::Url::parse(installer_url).context("Invalid installer URL")?;
    if !matches!(parsed_url.scheme(), "https" | "http") {
        return Err(anyhow!("Installer URL must use http or https"));
    }

    let clean_name = sanitize_installer_name(
        file_name.unwrap_or_else(|| {
            parsed_url
                .path_segments()
                .and_then(|mut s| s.next_back())
                .unwrap_or("bitchord-update-setup.exe")
        }),
    );
    let lower = clean_name.to_ascii_lowercase();
    if !(lower.ends_with(".exe") || lower.ends_with(".msi")) {
        return Err(anyhow!(
            "Unsupported installer filename (expected .exe or .msi): {clean_name}"
        ));
    }

    let dir = updates_dir();
    fs::create_dir_all(&dir).context("Failed to create updates directory")?;
    let final_path = dir.join(&clean_name);
    let part_path = dir.join(format!("{clean_name}.part"));

    let expected_norm = normalize_sha256(expected_sha256);

    // Reuse already verified file if present.
    if final_path.is_file() {
        if let Some(expected) = expected_norm.as_deref() {
            if let Ok(actual) = compute_file_sha256(&final_path) {
                if actual == expected {
                    on_progress(UpdateDownloadProgress {
                        received_bytes: fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0),
                        total_bytes: fs::metadata(&final_path).ok().map(|m| m.len()),
                        phase: "ready".into(),
                        message: Some("Update already downloaded and verified.".into()),
                    });
                    return Ok(final_path);
                }
            }
        }
    }

    let mut resp = http
        .get(installer_url)
        .timeout(std::time::Duration::from_secs(600))
        .send()
        .await
        .context("Failed to start installer download")?;

    if !resp.status().is_success() {
        return Err(anyhow!(
            "Installer download failed with HTTP {}",
            resp.status().as_u16()
        ));
    }

    let total_bytes = resp.content_length();
    let mut file = fs::File::create(&part_path).context("Failed to create temporary update file")?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;

    on_progress(UpdateDownloadProgress {
        received_bytes: 0,
        total_bytes,
        phase: "downloading".into(),
        message: None,
    });

    while let Some(chunk) = resp.chunk().await.context("Download interrupted")? {
        file.write_all(&chunk).context("Failed writing update chunk")?;
        hasher.update(&chunk);
        received = received.saturating_add(chunk.len() as u64);
        on_progress(UpdateDownloadProgress {
            received_bytes: received,
            total_bytes,
            phase: "downloading".into(),
            message: None,
        });
    }
    file.flush().context("Failed flushing update file")?;
    drop(file);

    on_progress(UpdateDownloadProgress {
        received_bytes: received,
        total_bytes,
        phase: "verifying".into(),
        message: Some("Verifying installer integrity...".into()),
    });

    let actual_sha = hex::encode(hasher.finalize());
    if let Some(expected) = expected_norm.as_deref() {
        if actual_sha != expected {
            let _ = fs::remove_file(&part_path);
            return Err(anyhow!(
                "SHA-256 verification failed (expected {expected}, got {actual_sha})"
            ));
        }
    }

    let _ = fs::remove_file(&final_path);
    fs::rename(&part_path, &final_path).context("Failed finalizing downloaded installer")?;

    on_progress(UpdateDownloadProgress {
        received_bytes: received,
        total_bytes: Some(received),
        phase: "ready".into(),
        message: Some("Update verified and ready to install.".into()),
    });

    Ok(final_path)
}

pub fn extract_web_bundle_zip(zip_path: &Path, target_dir: &Path) -> Result<()> {
    use std::path::Component;

    let file = fs::File::open(zip_path)
        .with_context(|| format!("Failed to open web bundle {}", zip_path.display()))?;
    let mut archive = zip::ZipArchive::new(file).context("Invalid web OTA zip archive")?;

    let staging = target_dir.with_extension("staging");
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    fs::create_dir_all(&staging).context("Failed to create OTA staging directory")?;

    let extract_res = (|| -> Result<()> {
        for idx in 0..archive.len() {
            let mut entry = archive.by_index(idx).context("Failed reading zip entry")?;
            let raw_name = entry.name()?.replace('\\', "/");
            if raw_name.is_empty() || raw_name.starts_with('/') || raw_name.contains(':') {
                anyhow::bail!("Unsafe web bundle entry path: {raw_name}");
            }
            let rel_path = Path::new(&raw_name);
            let mut clean_rel = PathBuf::new();
            for comp in rel_path.components() {
                match comp {
                    Component::Normal(p) => clean_rel.push(p),
                    Component::CurDir => {}
                    _ => anyhow::bail!("Unsafe web bundle path traversal: {raw_name}"),
                }
            }
            if clean_rel.as_os_str().is_empty() {
                continue;
            }
            let out_path = staging.join(&clean_rel);
            if entry.is_dir() {
                fs::create_dir_all(&out_path)?;
            } else {
                if let Some(parent) = out_path.parent() {
                    fs::create_dir_all(parent)?;
                }
                let mut out_file = fs::File::create(&out_path)?;
                std::io::copy(&mut entry, &mut out_file)?;
            }
        }
        if !staging.join("index.html").is_file() {
            anyhow::bail!("Web OTA bundle is missing index.html");
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    if target_dir.exists() {
        let _ = fs::remove_dir_all(target_dir);
    }
    fs::rename(&staging, target_dir).context("Failed finalizing extracted web OTA bundle")?;
    Ok(())
}

pub async fn download_and_extract_web_bundle<F>(
    http: &reqwest::Client,
    bundle_url: &str,
    version: &str,
    expected_sha256: Option<&str>,
    mut on_progress: F,
) -> Result<PathBuf>
where
    F: FnMut(UpdateDownloadProgress),
{
    let parsed_url = url::Url::parse(bundle_url).context("Invalid web bundle URL")?;
    if !matches!(parsed_url.scheme(), "https" | "http") {
        return Err(anyhow!("Web bundle URL must use http or https"));
    }

    let clean_ver = version.trim_start_matches(['v', 'V']);
    if parse_semver(clean_ver).is_none() {
        return Err(anyhow!("Invalid OTA target version: {version}"));
    }

    let ota_root = updates_dir().join("web-ota");
    fs::create_dir_all(&ota_root).context("Failed to create web-ota directory")?;
    let target_dir = ota_root.join(clean_ver);
    let zip_part = ota_root.join(format!("{clean_ver}.zip.part"));

    let mut resp = http
        .get(bundle_url)
        .timeout(std::time::Duration::from_secs(300))
        .send()
        .await
        .context("Failed to start web update download")?;
    if !resp.status().is_success() {
        return Err(anyhow!(
            "Web update download failed with HTTP {}",
            resp.status().as_u16()
        ));
    }

    let total_bytes = resp.content_length();
    let mut file = fs::File::create(&zip_part).context("Failed creating temporary web bundle")?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;

    on_progress(UpdateDownloadProgress {
        received_bytes: 0,
        total_bytes,
        phase: "downloading".into(),
        message: None,
    });

    while let Some(chunk) = resp.chunk().await.context("Web update download interrupted")? {
        file.write_all(&chunk).context("Failed writing web update chunk")?;
        hasher.update(&chunk);
        received = received.saturating_add(chunk.len() as u64);
        on_progress(UpdateDownloadProgress {
            received_bytes: received,
            total_bytes,
            phase: "downloading".into(),
            message: None,
        });
    }
    file.flush().context("Failed flushing web update archive")?;
    drop(file);

    on_progress(UpdateDownloadProgress {
        received_bytes: received,
        total_bytes,
        phase: "verifying".into(),
        message: Some("Verifying web update integrity...".into()),
    });

    let actual_sha = hex::encode(hasher.finalize());
    if let Some(expected) = normalize_sha256(expected_sha256) {
        if actual_sha != expected {
            let _ = fs::remove_file(&zip_part);
            return Err(anyhow!(
                "Web update SHA-256 verification failed (expected {expected}, got {actual_sha})"
            ));
        }
    }

    on_progress(UpdateDownloadProgress {
        received_bytes: received,
        total_bytes: Some(received),
        phase: "extracting".into(),
        message: Some("Applying web update inside app...".into()),
    });

    let extract_res = extract_web_bundle_zip(&zip_part, &target_dir);
    let _ = fs::remove_file(&zip_part);
    extract_res?;

    on_progress(UpdateDownloadProgress {
        received_bytes: received,
        total_bytes: Some(received),
        phase: "ready".into(),
        message: Some("Quick update ready. Reload UI to finish.".into()),
    });

    Ok(target_dir)
}

fn pending_install_path() -> PathBuf {
    updates_dir().join("pending-install.json")
}

pub fn save_pending_install(installer_path: &Path) -> Result<()> {
    let dir = updates_dir();
    let canonical_dir = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
    let canonical_file = fs::canonicalize(installer_path)
        .with_context(|| format!("Downloaded update not found at {}", installer_path.display()))?;
    if !canonical_file.starts_with(&canonical_dir) {
        return Err(anyhow!(
            "Refusing to schedule update outside BitChord updates folder"
        ));
    }
    fs::create_dir_all(&dir)?;
    let payload = PendingInstall {
        path: strip_windows_verbatim_prefix(&canonical_file)
            .to_string_lossy()
            .to_string(),
    };
    fs::write(pending_install_path(), serde_json::to_vec_pretty(&payload)?)?;
    Ok(())
}

pub fn clear_pending_install() -> Result<()> {
    let p = pending_install_path();
    if p.exists() {
        fs::remove_file(p)?;
    }
    Ok(())
}

pub fn take_pending_install() -> Option<PathBuf> {
    let p = pending_install_path();
    let raw = fs::read_to_string(&p).ok()?;
    let _ = fs::remove_file(&p);
    let parsed = serde_json::from_str::<PendingInstall>(&raw).ok()?;
    let candidate = PathBuf::from(parsed.path);
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateApplyMode {
    PortableExe,
    NsisSilent,
    MsiSilent,
}

impl UpdateApplyMode {
    pub fn as_arg(self) -> &'static str {
        match self {
            Self::PortableExe => "portable_exe",
            Self::NsisSilent => "nsis_silent",
            Self::MsiSilent => "msi_silent",
        }
    }
}

pub fn detect_apply_mode(file_name: &str) -> Result<UpdateApplyMode> {
    let lower = file_name.trim().to_ascii_lowercase();
    if lower.ends_with(".msi") {
        Ok(UpdateApplyMode::MsiSilent)
    } else if lower.ends_with(".exe") {
        if lower.contains("setup") || lower.contains("installer") || lower.contains("nsis") {
            Ok(UpdateApplyMode::NsisSilent)
        } else {
            Ok(UpdateApplyMode::PortableExe)
        }
    } else {
        Err(anyhow!(
            "Update package must be a Windows .exe or .msi binary: {file_name}"
        ))
    }
}

pub fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

pub fn build_apply_script_ps1() -> &'static str {
    r#"param(
  [Parameter(Mandatory=$true)][int]$TargetPid,
  [Parameter(Mandatory=$true)][string]$SourcePath,
  [Parameter(Mandatory=$true)][string]$TargetExe,
  [Parameter(Mandatory=$true)][string]$Mode,
  [switch]$NoRelaunch
)
$ErrorActionPreference = 'Stop'

function Normalize-WinPath([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return $p }
  if ($p.StartsWith('\\?\UNC\')) { return '\\' + $p.Substring(8) }
  if ($p.StartsWith('\\?\')) { return $p.Substring(4) }
  return $p
}

$SourcePath = Normalize-WinPath $SourcePath
$TargetExe = Normalize-WinPath $TargetExe
$logDir = [System.IO.Path]::GetDirectoryName($SourcePath)
$logPath = [System.IO.Path]::Combine($logDir, 'last-update.log')

function Write-Log([string]$msg) {
  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff')
  try {
    [System.IO.File]::AppendAllText($logPath, "[$ts] $msg`r`n", [System.Text.Encoding]::UTF8)
  } catch {}
}

function Get-ExeSha256([string]$path) {
  if (Test-Path -LiteralPath $path) {
    try { return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash } catch { return $null }
  }
  return $null
}

function Wait-FileUnlocked([string]$path, [int]$maxAttempts) {
  if (-not (Test-Path -LiteralPath $path)) { return $true }
  for ($i = 0; $i -lt $maxAttempts; $i++) {
    try {
      $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $fs.Close()
      return $true
    } catch {
      Start-Sleep -Milliseconds 250
    }
  }
  return $false
}

function Wait-FileReadable([string]$path, [int]$maxAttempts) {
  for ($i = 0; $i -lt $maxAttempts; $i++) {
    if (Test-Path -LiteralPath $path) {
      try {
        $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $fs.Close()
        return $true
      } catch {}
    }
    Start-Sleep -Milliseconds 250
  }
  return $false
}

$launchExe = $TargetExe
$installSucceeded = $false

try {
  Write-Log "Starting update worker Mode=$Mode TargetPid=$TargetPid TargetExe=$TargetExe SourcePath=$SourcePath"

  for ($i = 0; $i -lt 120; $i++) {
    if (-not (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 250
  }

  $exeName = [System.IO.Path]::GetFileNameWithoutExtension($TargetExe)
  for ($i = 0; $i -lt 40; $i++) {
    $others = Get-Process -Name $exeName -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $TargetExe }
    if (-not $others) { break }
    Start-Sleep -Milliseconds 250
  }

  $unlocked = Wait-FileUnlocked -path $TargetExe -maxAttempts 60
  Write-Log "Target unlock status=$unlocked"

  $preHash = Get-ExeSha256 -path $TargetExe
  $targetDir = [System.IO.Path]::GetDirectoryName($TargetExe)

  if ($Mode -eq 'portable_exe') {
    $backup = "$TargetExe.bak"
    if (Test-Path -LiteralPath $backup) {
      Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    }
    try {
      if (Test-Path -LiteralPath $TargetExe) {
        Move-Item -LiteralPath $TargetExe -Destination $backup -Force
      }
      Copy-Item -LiteralPath $SourcePath -Destination $TargetExe -Force
      $postHash = Get-ExeSha256 -path $TargetExe
      $installSucceeded = ($null -ne $postHash) -and ($postHash -ne $preHash -or $null -eq $preHash)
      Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    } catch {
      Write-Log "Portable replace failed: $($_.Exception.Message)"
      if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $TargetExe)) {
        Move-Item -LiteralPath $backup -Destination $TargetExe -Force -ErrorAction SilentlyContinue
      }
      throw
    }
  } elseif ($Mode -eq 'nsis_silent') {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $SourcePath
    # NSIS requires /D= to be the final argument and completely unquoted even when paths contain spaces.
    $psi.Arguments = "/S /UPDATE /D=$targetDir"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $proc = [System.Diagnostics.Process]::Start($psi)
    $proc.WaitForExit()
    $exitCode = $proc.ExitCode
    Write-Log "NSIS exited with code=$exitCode args=$($psi.Arguments)"

    for ($i = 0; $i -lt 80; $i++) {
      $helpers = Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessName -match '^(_?Au_|uninstall)' -and $_.Path -and (
          $_.Path.StartsWith($targetDir, [System.StringComparison]::OrdinalIgnoreCase) -or
          $_.Path.StartsWith([System.IO.Path]::GetTempPath(), [System.StringComparison]::OrdinalIgnoreCase)
        )
      }
      if (-not $helpers) { break }
      Start-Sleep -Milliseconds 250
    }

    Start-Sleep -Milliseconds 300
    $postHash = Get-ExeSha256 -path $launchExe
    if (($null -eq $postHash) -or ($postHash -eq $preHash)) {
      $regRoots = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
      )
      $entry = Get-ItemProperty $regRoots -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'BitChord' } | Select-Object -First 1
      if ($entry -and $entry.InstallLocation) {
        $cleanLoc = $entry.InstallLocation.Trim().Trim('"')
        $candidate = [System.IO.Path]::Combine($cleanLoc, [System.IO.Path]::GetFileName($TargetExe))
        if (Test-Path -LiteralPath $candidate) {
          $launchExe = $candidate
          $postHash = Get-ExeSha256 -path $launchExe
        }
      }
    }
    $installSucceeded = ($exitCode -eq 0) -and ($null -ne $postHash) -and ($null -eq $preHash -or $postHash -ne $preHash)
    Write-Log "NSIS verification launchExe=$launchExe preHash=$preHash postHash=$postHash installSucceeded=$installSucceeded"
  } elseif ($Mode -eq 'msi_silent') {
    $proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$SourcePath`"", '/qn', '/norestart') -PassThru -WindowStyle Hidden
    $proc.WaitForExit()
    $exitCode = $proc.ExitCode
    Write-Log "MSI exited with code=$exitCode"
    $postHash = Get-ExeSha256 -path $launchExe
    $installSucceeded = (($exitCode -eq 0) -or ($exitCode -eq 3010)) -and ($null -ne $postHash)
  }

  if ($installSucceeded -and (Test-Path -LiteralPath $SourcePath)) {
    Remove-Item -LiteralPath $SourcePath -Force -ErrorAction SilentlyContinue
    Write-Log "Cleaned up installer cache $SourcePath"
  } else {
    Write-Log "Kept installer cache installSucceeded=$installSucceeded"
  }
} catch {
  Write-Log "FATAL update error: $($_.Exception.Message)"
}

if ($NoRelaunch) {
  Write-Log "Skipping relaunch because install ran on app exit"
} elseif (Wait-FileReadable -path $launchExe -maxAttempts 40) {
  $launchDir = [System.IO.Path]::GetDirectoryName($launchExe)
  Start-Process -FilePath $launchExe -WorkingDirectory $launchDir
  Write-Log "Relaunched $launchExe"
} else {
  Write-Log "Target executable not readable for relaunch: $launchExe"
}
"#
}

pub fn apply_downloaded_update(path: &Path) -> Result<()> {
    apply_downloaded_update_opts(path, true)
}

pub fn apply_downloaded_update_opts(path: &Path, relaunch: bool) -> Result<()> {
    let dir = updates_dir();
    let canonical_dir = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
    let canonical_file = fs::canonicalize(path)
        .with_context(|| format!("Downloaded update not found at {}", path.display()))?;

    if !canonical_file.starts_with(&canonical_dir) {
        return Err(anyhow!(
            "Refusing to apply update outside BitChord updates folder"
        ));
    }

    let file_name = canonical_file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let mode = detect_apply_mode(file_name)?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let clean_dir = strip_windows_verbatim_prefix(&canonical_dir);
        let clean_source = strip_windows_verbatim_prefix(&canonical_file);
        let target_exe = strip_windows_verbatim_prefix(
            &std::env::current_exe().context("Unable to locate running executable")?,
        );
        let script_path = clean_dir.join("apply-update.ps1");
        fs::write(&script_path, build_apply_script_ps1())
            .context("Failed to write in-app self-update helper")?;

        let mut cmd = std::process::Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
        ])
        .arg(&script_path)
        .arg("-TargetPid")
        .arg(std::process::id().to_string())
        .arg("-SourcePath")
        .arg(&clean_source)
        .arg("-TargetExe")
        .arg(&target_exe)
        .arg("-Mode")
        .arg(mode.as_arg());
        if !relaunch {
            cmd.arg("-NoRelaunch");
        }
        cmd.creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .context("Failed to launch silent self-update worker")?;
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (mode, relaunch);
        Err(anyhow!(
            "Silent self-update is only supported on Windows"
        ))
    }
}

pub fn launch_downloaded_installer(path: &Path) -> Result<()> {
    apply_downloaded_update(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_release(tag: &str, exe: Option<&str>, sha: Option<&str>) -> ReleaseItem {
        let mut assets = Vec::new();
        if let Some(name) = exe {
            assets.push(ReleaseAssetItem {
                name: name.to_string(),
                download_url: format!("https://example.invalid/downloads/{name}"),
                sha256: sha.map(|s| s.to_string()),
            });
        }
        ReleaseItem {
            tag_name: tag.to_string(),
            draft: false,
            prerelease: tag.contains('-'),
            html_url: Some(format!("https://example.invalid/releases/{tag}")),
            body: Some(format!("Notes for {tag}")),
            assets,
        }
    }

    #[test]
    fn semver_parses_and_orders_prerelease_and_stable() {
        let beta = parse_semver("v0.8.0-beta.808").expect("parse beta");
        let beta_next = parse_semver("0.8.0-beta.809").expect("parse beta next");
        let stable = parse_semver("v0.8.0").expect("parse stable");
        let next_minor = parse_semver("0.9.0").expect("parse minor");

        assert!(beta < beta_next);
        assert!(beta_next < stable);
        assert!(stable < next_minor);
    }

    #[test]
    fn enforces_max_three_major_or_minor_patch_lag_and_ignores_hotfixes() {
        // 5 hotfixes within 0.8.x should NEVER trigger mandatory lock.
        let hotfixes = vec![
            mk_release("v0.8.1", Some("BitChord-0.8.1-x64-setup.exe"), None),
            mk_release("v0.8.2", Some("BitChord-0.8.2-x64-setup.exe"), None),
            mk_release("v0.8.3", Some("BitChord-0.8.3-x64-setup.exe"), None),
            mk_release("v0.8.4", Some("BitChord-0.8.4-x64-setup.exe"), None),
            mk_release("v0.8.5", Some("BitChord-0.8.5-x64-setup.exe"), None),
        ];
        let res_hotfix = evaluate_releases("0.8.0", &hotfixes, None);
        assert_eq!(res_hotfix.status, "available");
        assert_eq!(res_hotfix.major_patch_lag, 0);
        assert!(!res_hotfix.mandatory);

        // Exactly 3 major/minor patches behind (0.9, 0.10, 0.11): allowed (optional auto-update).
        let three_behind = vec![
            mk_release("v0.9.0", Some("BitChord-0.9.0-x64-setup.exe"), None),
            mk_release("v0.10.0", Some("BitChord-0.10.0-x64-setup.exe"), None),
            mk_release("v0.11.0", Some("BitChord-0.11.0-x64-setup.exe"), None),
        ];
        let res_three = evaluate_releases("0.8.0-beta.808", &three_behind, None);
        assert_eq!(res_three.status, "available");
        assert_eq!(res_three.major_patch_lag, 3);
        assert!(!res_three.mandatory);
        assert_eq!(res_three.latest_version.as_deref(), Some("0.11.0"));

        // 4 major/minor patches behind (0.9, 0.10, 0.11, 0.12): mandatory lock!
        let four_behind = vec![
            mk_release("v0.9.0", Some("BitChord-0.9.0-x64-setup.exe"), None),
            mk_release("v0.10.1", Some("BitChord-0.10.1-x64-setup.exe"), None),
            mk_release("v0.11.0", Some("BitChord-0.11.0-x64-setup.exe"), None),
            mk_release("v0.12.0", Some("BitChord-0.12.0-x64-setup.exe"), None),
        ];
        let res_four = evaluate_releases("0.8.0", &four_behind, None);
        assert_eq!(res_four.status, "mandatory");
        assert_eq!(res_four.major_patch_lag, 4);
        assert!(res_four.mandatory);
        assert_eq!(
            res_four.installer_file_name.as_deref(),
            Some("BitChord-0.12.0-x64-setup.exe")
        );

        // Single-entry manifest fallback with version jump 0.8.0 -> 0.12.0 calculates numeric lag 4.
        let single_jump = vec![mk_release("v0.12.0", Some("BitChord-0.12.0.msi"), None)];
        let res_single = evaluate_releases("0.8.0", &single_jump, None);
        assert_eq!(res_single.major_patch_lag, 4);
        assert!(res_single.mandatory);
    }

    #[test]
    fn parses_github_and_custom_feeds_and_checksums() {
        let custom_json = r#"{
            "releases": [
                {
                    "version": "0.12.0",
                    "releaseUrl": "https://example.test/r/0.12.0",
                    "installerUrl": "https://example.test/BitChord-0.12.0-x64-setup.exe",
                    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "notes": "Major release"
                }
            ]
        }"#;
        let parsed = parse_release_feed_json(custom_json).expect("parse custom feed");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].assets[0].name, "BitChord-0.12.0-x64-setup.exe");

        let sums = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  other.zip\n\
                    cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc *BitChord-0.12.0-x64-setup.exe\n";
        assert_eq!(
            parse_sha256_from_checksum_text(sums, "BitChord-0.12.0-x64-setup.exe").as_deref(),
            Some("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc")
        );
    }

    #[test]
    fn prefers_portable_binary_over_setup_for_standalone_runs_and_setup_for_installed_runs() {
        let assets = vec![
            ReleaseAssetItem {
                name: "BitChord-0.12.0-x64-setup.exe".into(),
                download_url: "https://example.invalid/setup.exe".into(),
                sha256: None,
            },
            ReleaseAssetItem {
                name: "BitChord-win-x64.exe".into(),
                download_url: "https://example.invalid/portable.exe".into(),
                sha256: None,
            },
            ReleaseAssetItem {
                name: "BitChord-0.12.0-x64.msi".into(),
                download_url: "https://example.invalid/pkg.msi".into(),
                sha256: None,
            },
        ];

        assert_eq!(
            select_windows_installer_for_mode(&assets, false).map(|a| a.name.as_str()),
            Some("BitChord-win-x64.exe")
        );
        assert_eq!(
            select_windows_installer_for_mode(&assets, true).map(|a| a.name.as_str()),
            Some("BitChord-0.12.0-x64-setup.exe")
        );

        assert_eq!(
            detect_apply_mode("BitChord-win-x64.exe").unwrap(),
            UpdateApplyMode::PortableExe
        );
        assert_eq!(
            detect_apply_mode("BitChord-0.12.0-x64-setup.exe").unwrap(),
            UpdateApplyMode::NsisSilent
        );
        assert_eq!(
            detect_apply_mode("BitChord-0.12.0-x64.msi").unwrap(),
            UpdateApplyMode::MsiSilent
        );
        assert!(build_apply_script_ps1().contains("portable_exe"));
        assert!(build_apply_script_ps1().contains("nsis_silent"));
        assert!(build_apply_script_ps1().contains("/S /UPDATE /D=$targetDir"));
        assert!(build_apply_script_ps1().contains("Wait-FileUnlocked"));
        assert!(build_apply_script_ps1().contains("Get-ExeSha256"));
        assert!(build_apply_script_ps1().contains("last-update.log"));
        assert!(build_apply_script_ps1().contains("if ($installSucceeded"));
        assert!(build_apply_script_ps1().contains("Normalize-WinPath"));
        assert!(!build_apply_script_ps1().contains("Join-Path"));
    }

    #[test]
    fn strips_windows_verbatim_extended_path_prefixes() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\C:\Users\Test\BitChord_1.3.1_x64-setup.exe")),
            PathBuf::from(r"C:\Users\Test\BitChord_1.3.1_x64-setup.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\setup.exe")),
            PathBuf::from(r"\\server\share\setup.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"D:\Program File\BitChord\bitchord-desktop.exe")),
            PathBuf::from(r"D:\Program File\BitChord\bitchord-desktop.exe")
        );
    }

    #[test]
    fn routes_web_ota_only_for_non_major_matching_native_hash() {
        let mut rel = mk_release("v1.80.3", Some("BitChord_1.80.3_x64-setup.exe"), None);
        rel.assets.push(ReleaseAssetItem {
            name: "bitchord-web-1.80.3.zip".into(),
            download_url: "https://example.invalid/bitchord-web-1.80.3.zip".into(),
            sha256: None,
        });
        let manifest = UpdateManifest {
            version: "1.80.3".into(),
            native_version: Some("1.80.2".into()),
            native_hash: "abc123".into(),
            web_bundle_file_name: Some("bitchord-web-1.80.3.zip".into()),
            web_bundle_sha256: Some(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            ),
            web_bundle_size: Some(1_500_000),
            installer_file_name: Some("BitChord_1.80.3_x64-setup.exe".into()),
            installer_sha256: None,
        };

        let web = evaluate_releases_with_manifest(
            "1.80.2",
            &[rel.clone()],
            None,
            Some(&manifest),
            Some("abc123"),
        );
        assert_eq!(web.update_kind, "web");
        assert!(!web.requires_restart);
        assert_eq!(
            web.web_bundle_url.as_deref(),
            Some("https://example.invalid/bitchord-web-1.80.3.zip")
        );
        assert_eq!(web.web_bundle_size, Some(1_500_000));

        let mismatch = evaluate_releases_with_manifest(
            "1.80.2",
            &[rel.clone()],
            None,
            Some(&manifest),
            Some("different-hash"),
        );
        assert_eq!(mismatch.update_kind, "full");
        assert!(mismatch.requires_restart);

        let no_manifest =
            evaluate_releases_with_manifest("1.80.2", &[rel], None, None, Some("abc123"));
        assert_eq!(no_manifest.update_kind, "full");

        let mut major_rel = mk_release("v2.0.0", Some("BitChord_2.0.0_x64-setup.exe"), None);
        major_rel.assets.push(ReleaseAssetItem {
            name: "bitchord-web-2.0.0.zip".into(),
            download_url: "https://example.invalid/bitchord-web-2.0.0.zip".into(),
            sha256: None,
        });
        let major_manifest = UpdateManifest {
            version: "2.0.0".into(),
            native_version: Some("1.80.2".into()),
            native_hash: "abc123".into(),
            web_bundle_file_name: Some("bitchord-web-2.0.0.zip".into()),
            web_bundle_sha256: None,
            web_bundle_size: None,
            installer_file_name: None,
            installer_sha256: None,
        };
        let major = evaluate_releases_with_manifest(
            "1.80.2",
            &[major_rel],
            None,
            Some(&major_manifest),
            Some("abc123"),
        );
        assert_eq!(major.update_kind, "full");
        assert!(major.requires_restart);
    }

    #[test]
    fn extracts_valid_web_bundle_and_rejects_zip_slip() {
        let tmp = std::env::temp_dir().join(format!("bitchord-ota-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let good_zip = tmp.join("good.zip");
        {
            let f = fs::File::create(&good_zip).unwrap();
            let mut writer = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("index.html", opts).unwrap();
            writer.write_all(b"<html>ok</html>").unwrap();
            writer.start_file("assets/app.js", opts).unwrap();
            writer.write_all(b"console.log('ok')").unwrap();
            writer.finish().unwrap();
        }
        let target = tmp.join("extracted");
        extract_web_bundle_zip(&good_zip, &target).unwrap();
        assert_eq!(
            fs::read_to_string(target.join("index.html")).unwrap(),
            "<html>ok</html>"
        );
        assert!(target.join("assets/app.js").is_file());

        let evil_zip = tmp.join("evil.zip");
        {
            let f = fs::File::create(&evil_zip).unwrap();
            let mut writer = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("../escape.txt", opts).unwrap();
            writer.write_all(b"bad").unwrap();
            writer.finish().unwrap();
        }
        assert!(extract_web_bundle_zip(&evil_zip, &tmp.join("evil-out")).is_err());
        let _ = fs::remove_dir_all(&tmp);
    }
}
